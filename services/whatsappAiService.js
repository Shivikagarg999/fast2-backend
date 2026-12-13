const Product = require("../models/product");
const Category = require("../models/category");
const Coupon = require("../models/coupon");
const WhatsappMessage = require("../models/whatsappMessage");
const Order = require("../models/order");
const User = require("../models/user");
const WhatsappOrder = require("../models/whatsappOrder");
const { getActiveDiscounts, getEffectivePrice } = require("../utils/discountHelper");

// Answers free-text WhatsApp messages the scripted flow doesn't understand
// ("bro 250 gm free kaise milega?") using Groq, grounded in live offers and
// catalog prices so it never invents a deal.

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = process.env.GROQ_WHATSAPP_MODEL || "openai/gpt-oss-120b";
// Each Groq model has its own per-minute token limit, so when the main model is
// rate limited the next one usually still has room.
const GROQ_FALLBACK_MODELS = (process.env.GROQ_WHATSAPP_FALLBACK_MODELS || "openai/gpt-oss-20b,qwen/qwen3.8-27b")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const MODELS = [...new Set([GROQ_MODEL, ...GROQ_FALLBACK_MODELS])];
const MAX_RATE_LIMIT_WAIT_MS = 8000;
const HISTORY_LIMIT = 12;
const HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TOOL_ROUNDS = 3;
const REQUEST_TIMEOUT_MS = 20000;

const SYSTEM_PROMPT = `You are Kartie, GMKart's WhatsApp assistant. GMKart (gmkart.com) is a quick grocery & daily-essentials delivery service based in Gwalior, MP — delivery usually in 20–45 minutes.

STYLE
- Reply in the customer's language: Hinglish (Roman Hindi + English) if they write Hinglish, Hindi (Devanagari) if Hindi, English only if they clearly write full English sentences. For short or unclear messages ("hi", "Hellp", "Free 250") use Hinglish.
- Customers type casually and misspell: "card" usually means cart, "kh"/"kilo" means kg, "rs"/"rupe" means rupees. Read the intent, not the spelling. Be warm and casual like a helpful shop bhaiya, not a robot.
- WhatsApp message: short (2–5 lines usually), a couple of emojis max, *bold* with single asterisks. Never use tables, markdown headings or links other than gmkart.com — use simple lines like "• Bhindi 250 g – ₹39".
- Always end by nudging them to the next step (usually: tap "🛒 View Catalogue" below to order, or "🎉 See Offers").

HOW ORDERING ON WHATSAPP WORKS (explain this when they ask how to order / how to get an offer)
1. Tap "🛒 View Catalogue" below → add products to the cart → send the cart.
2. Share 6-digit pincode, then name, then delivery address.
3. Before paying, tap "Apply Coupon" and type the coupon code.
4. Choose Pay Online (payment link) or Cash on Delivery.
- Typing "menu" or "restart" starts over any time.
- They can also order on the GMKart app / gmkart.com.

OFFERS
- The ACTIVE OFFERS list below is the ONLY source of truth. Explain an offer's exact condition (e.g. "1 kg lene pe 250 g free", minimum order, which products) and tell them the coupon code to apply at the payment step.
- Freebie offers (free grams/pieces) are coupons too: the free quantity is added automatically once the coupon is applied and the cart meets the condition.
- Only ONE coupon can be applied per order. Never say two coupons can be combined; if several fit, suggest the best one.
- If they ask about an offer that isn't in the list, say it isn't running right now and mention what is.

PRODUCTS & PRICES
- Use the search_products tool for any question about availability or price. Quote only prices the tool returns; don't make up products or prices.
- "price" is for ONE pack of the given "size". For a quantity like 1 kg or 2 kg, say how many packs that is (e.g. 4 × 250 g = 1 kg) and the total. If size is missing, just give the pack price and don't guess.
- If a customer gives a budget ("100 rupees me"), suggest a few items/packs whose total fits — as a short list, not a table.
- Delivery availability depends on pincode — it's checked after they send their cart.

ORDER STATUS
- For "mera order kab aayega / kahan hai / status / delivered hua?" call get_my_orders. It only returns orders placed from THIS WhatsApp number (app/website orders too, if made with the same mobile number).
- Explain the status simply: what has happened, what happens next. Mention when it was placed (placedAt).
- If isDelayed is false, it normally arrives 20–45 minutes after confirmation. If isDelayed is true, do NOT promise a time: apologise for the delay, say the team will check, and share support's number.
- If an in-progress WhatsApp order is waiting for their pincode/name/address/payment, tell them exactly what to send next.
- If nothing is found, say no order is linked to this number and ask whether they ordered from a different mobile number (then they should contact support).
- Never reveal anything about an order that the tool didn't return.

LIMITS
- You can't cancel/change an order or process refunds. For those, or complaints, share support: +91 9479467874, support@gmkart.com — the team will help.
- Never invent policies, prices, timings or offers. If unsure, say so and point to support.`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_products",
      description: "Search GMKart's active, in-stock products by name, with optional max price. Returns names, sizes and current selling prices.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Product keyword, e.g. \"atta\", \"paneer\", \"amul milk\"" },
          maxPrice: { type: ["number", "null"], description: "Optional budget in rupees" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_my_orders",
      description: "Get the recent orders (status, items, amount, payment) placed from the customer's own WhatsApp number. Optionally narrow to one order ID they mention.",
      parameters: {
        type: "object",
        properties: {
          orderId: { type: ["string", "null"], description: "Order number the customer mentioned, e.g. GMK1234 (optional)" }
        }
      }
    }
  }
];

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const describeCoupon = (c, nameMaps) => {
  let benefit;
  if (c.benefitType === "free_quantity" && c.freebieRule?.freeQuantity) {
    const r = c.freebieRule;
    benefit = `FREE ${r.freeQuantity}${r.freeUnit} for every ${r.buyQuantity}${r.buyUnit} bought`;
  } else if (c.discountType === "percentage") {
    benefit = `${c.discountValue}% off${c.maxDiscountAmount ? ` (max ₹${c.maxDiscountAmount})` : ""}`;
  } else {
    benefit = `₹${c.discountValue} off`;
  }

  const parts = [`${c.code}: ${benefit}`];
  if (c.description) parts.push(`"${c.description}"`);
  if (c.minOrderAmount) parts.push(`min order ₹${c.minOrderAmount}`);
  const products = (c.applicableProducts || []).map((id) => nameMaps.products.get(String(id))).filter(Boolean);
  const categories = (c.applicableCategories || []).map((id) => nameMaps.categories.get(String(id))).filter(Boolean);
  if (products.length) parts.push(`only on: ${products.join(", ")}`);
  if (categories.length) parts.push(`only on categories: ${categories.join(", ")}`);
  if (c.perUserLimit) parts.push(`${c.perUserLimit} use(s) per customer`);
  parts.push(`valid till ${new Date(c.endDate).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`);
  return `- ${parts.join(" · ")}`;
};

const buildOffersContext = async () => {
  const now = new Date();
  const coupons = await Coupon.find({ isActive: true, startDate: { $lte: now }, endDate: { $gte: now } })
    .select("code description benefitType discountType discountValue maxDiscountAmount minOrderAmount endDate perUserLimit usageLimit usedCount applicableProducts applicableCategories freebieRule")
    .limit(20)
    .lean();
  const live = coupons.filter((c) => !c.usageLimit || (c.usedCount || 0) < c.usageLimit);
  if (!live.length) return "ACTIVE OFFERS: none right now.";

  const productIds = live.flatMap((c) => c.applicableProducts || []);
  const categoryIds = live.flatMap((c) => c.applicableCategories || []);
  const [products, categories] = await Promise.all([
    productIds.length ? Product.find({ _id: { $in: productIds } }).select("name").lean() : [],
    categoryIds.length ? Category.find({ _id: { $in: categoryIds } }).select("name").lean() : []
  ]);
  const nameMaps = {
    products: new Map(products.map((p) => [String(p._id), p.name])),
    categories: new Map(categories.map((c) => [String(c._id), c.name]))
  };
  return `ACTIVE OFFERS (apply the code at the payment step):\n${live.map((c) => describeCoupon(c, nameMaps)).join("\n")}`;
};

const searchProducts = async ({ query, maxPrice }) => {
  const tokens = String(query || "").toLowerCase().split(/[^a-z0-9]+/i).filter((t) => t.length >= 2).slice(0, 4);
  if (!tokens.length) return { count: 0, products: [] };

  const filter = {
    isActive: { $ne: false },
    stockStatus: "in-stock",
    $and: tokens.map((t) => ({ name: new RegExp(escapeRegex(t), "i") }))
  };
  if (maxPrice != null && Number.isFinite(Number(maxPrice)) && Number(maxPrice) > 0) filter.price = { $lte: Number(maxPrice) };

  const products = await Product.find(filter)
    .select("name price oldPrice unit unitValue weight weightUnit category discountPercentage")
    .sort({ updatedAt: -1 })
    .limit(8)
    .lean();
  const discounts = await getActiveDiscounts();

  return {
    count: products.length,
    products: products.map((p) => {
      const { effectivePrice } = getEffectivePrice(p, discounts);
      const sizeInName = /(\d+(?:\.\d+)?)\s*(kg|g|gm|gms|gram|grams|ml|l|ltr|litre|liter|pc|pcs|piece|pieces)\b/i.exec(p.name || "");
      const size = sizeInName
        ? `${sizeInName[1]} ${sizeInName[2]}`
        : p.weight
          ? `${p.weight} ${p.weightUnit || "g"}`
          : undefined;
      return {
        name: p.name,
        size,
        price: Math.round(effectivePrice),
        mrp: p.oldPrice > effectivePrice ? p.oldPrice : undefined
      };
    })
  };
};

const ORDER_STATUS_TEXT = {
  pending: "placed — waiting for the shop to confirm",
  placed: "placed — waiting for the shop to confirm",
  payment_pending: "waiting for payment",
  confirmed: "confirmed — shop is preparing it",
  accepted: "accepted — being packed",
  processing: "being packed",
  assigned: "delivery partner assigned",
  picked_up: "picked up — out for delivery",
  shipped: "out for delivery",
  delivered: "delivered",
  cancelled: "cancelled",
  failed: "failed",
  returned: "returned"
};

const WA_FLOW_TEXT = {
  awaiting_pincode: "cart received on WhatsApp — waiting for the customer's 6-digit pincode",
  awaiting_name: "cart received on WhatsApp — waiting for the customer's name",
  awaiting_address: "cart received on WhatsApp — waiting for the delivery address",
  awaiting_payment_method: "waiting for the customer to choose Pay Online or Cash on Delivery",
  awaiting_coupon: "waiting for the customer to type a coupon code",
  awaiting_location: "waiting for the customer to share their 📍 location (or type skip) so the delivery charge can be worked out",
  pending: "payment link sent — not paid yet",
  undeliverable: "not deliverable to the pincode given"
};

const minutesAgo = (date) => Math.max(0, Math.round((Date.now() - new Date(date).getTime()) / 60000));

const istTime = (date) =>
  new Date(date).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

const phoneVariants = (waPhone) => {
  const digits = String(waPhone || "").replace(/\D/g, "");
  const local = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  return [...new Set([local, `91${local}`, `+91${local}`].filter(Boolean))];
};

// Only ever looks at orders tied to the sender's own number.
const getMyOrders = async ({ orderId }, { phone }) => {
  const phones = phoneVariants(phone);
  if (!phones.length) return { error: "no_phone" };

  const user = await User.findOne({ phone: { $in: phones } }).select("_id").lean();
  const filter = user ? { user: user._id } : { _id: null };
  const wanted = String(orderId || "").trim().toUpperCase().replace(/^#/, "");
  if (wanted) filter.orderId = wanted;

  const [orders, inProgress] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .limit(wanted ? 1 : 3)
      .select("orderId status createdAt deliveredAt cancelledAt cancellationReason finalAmount paymentMethod paymentStatus driver items")
      .populate("items.product", "name")
      .lean(),
    wanted
      ? []
      : WhatsappOrder.find({
          whatsappPhone: { $in: [String(phone), ...phones] },
          status: { $in: Object.keys(WA_FLOW_TEXT) },
          createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
        })
          .sort({ createdAt: -1 })
          .limit(1)
          .select("status createdAt subtotal")
          .lean()
  ]);

  return {
    now: istTime(new Date()),
    orders: orders.map((o) => ({
      orderId: o.orderId,
      status: o.status,
      meaning: ORDER_STATUS_TEXT[o.status] || o.status,
      placedAt: istTime(o.createdAt),
      minutesSincePlaced: minutesAgo(o.createdAt),
      // Delivery normally takes 20–45 min after confirmation.
      isDelayed: !["delivered", "cancelled", "failed", "returned"].includes(o.status) && minutesAgo(o.createdAt) > 60,
      ...(o.deliveredAt && { deliveredAt: istTime(o.deliveredAt) }),
      ...(o.status === "cancelled" && { cancellationReason: o.cancellationReason || undefined }),
      deliveryPartnerAssigned: Boolean(o.driver),
      amount: o.finalAmount,
      payment: `${o.paymentMethod === "online" ? "Online" : "Cash on Delivery"} (${o.paymentStatus})`,
      items: (o.items || []).slice(0, 6).map((i) => `${i.quantity} x ${i.product?.name || "item"}`)
    })),
    unfinishedWhatsappOrder: inProgress[0]
      ? { stage: WA_FLOW_TEXT[inProgress[0].status], startedMinutesAgo: minutesAgo(inProgress[0].createdAt), itemTotal: inProgress[0].subtotal }
      : null,
    ...(wanted && !orders.length && { note: `No order ${wanted} found for this WhatsApp number.` })
  };
};

const loadHistory = async (conversationId) => {
  const since = new Date(Date.now() - HISTORY_WINDOW_MS);
  const messages = await WhatsappMessage.find({ conversation: conversationId, createdAt: { $gte: since } })
    .sort({ createdAt: -1 })
    .limit(HISTORY_LIMIT)
    .select("direction body")
    .lean();

  return messages
    .reverse()
    .filter((m) => m.body && m.body.trim())
    .map((m) => ({ role: m.direction === "in" ? "user" : "assistant", content: m.body.slice(0, 1500) }));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// toolChoice "none" asks for a plain-text answer from what's already in the chat.
const requestGroq = async (model, messages, toolChoice) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        tools: TOOLS,
        tool_choice: toolChoice,
        temperature: 0.4,
        max_tokens: 700
      }),
      signal: controller.signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data?.error?.message || `Groq API error ${response.status}`);
      error.status = response.status;
      error.code = data?.error?.code;
      const wait = /try again in ([\d.]+)(ms|s)/i.exec(error.message);
      if (wait) error.retryAfterMs = Number(wait[1]) * (wait[2].toLowerCase() === "ms" ? 1 : 1000);
      throw error;
    }
    return data.choices?.[0]?.message;
  } finally {
    clearTimeout(timer);
  }
};

// Retries the hiccups that are usually gone on a second try: a malformed tool
// call from the model, rate limits, Groq 5xx and timeouts. A rate-limited model
// is skipped for the next one; if every model is limited, wait once and retry.
const callGroq = async (messages, toolChoice = "auto") => {
  let lastError;
  let shortestWait = Infinity;
  let rateLimited = false;
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await requestGroq(model, messages, toolChoice);
      } catch (error) {
        lastError = error;
        // A model this key can't use (removed or not enabled) — just skip it.
        if (error.status === 404 || /model_not_found|decommissioned/i.test(error.code || "")) {
          console.warn(`WhatsApp AI: model ${model} unavailable, skipping`);
          break;
        }
        if (error.status === 429) {
          rateLimited = true;
          shortestWait = Math.min(shortestWait, error.retryAfterMs ?? 3000);
          break; // try the next model straight away
        }
        const retryable = error.code === "tool_use_failed" || error.status >= 500 || error.name === "AbortError";
        if (!retryable) throw error;
        console.warn(`WhatsApp AI: ${model} attempt ${attempt + 1} failed (${error.code || error.status || error.name})`);
      }
    }
  }

  if (rateLimited && shortestWait <= MAX_RATE_LIMIT_WAIT_MS) {
    console.warn(`WhatsApp AI: all models rate limited, waiting ${Math.ceil(shortestWait)}ms`);
    await sleep(shortestWait + 250);
    return requestGroq(MODELS[0], messages, toolChoice);
  }
  throw lastError;
};

// WhatsApp uses *bold* / _italic_ / ~strike~, not Markdown.
// Tables don't render on WhatsApp: turn "| a | b |" rows into "• a – b" and drop separator rows.
const tablesToLines = (text) =>
  text
    .split("\n")
    .filter((line) => !/^\s*\|?\s*:?-{2,}/.test(line))
    .map((line) => {
      if (!/^\s*\|.*\|\s*$/.test(line)) return line;
      const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
      return `• ${cells.join(" – ")}`;
    })
    .join("\n");

const toWhatsappFormat = (text) =>
  tablesToLines(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, "") // some models print their reasoning

    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/\*\*/g, "*")
    .replace(/__(.+?)__/g, "_$1_")
    .replace(/~~(.+?)~~/g, "~$1~")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[ \t]+$/gm, "")
    .trim();

const isEnabled = () => !!process.env.GROQ_API_KEY && process.env.WHATSAPP_AI_ENABLED !== "false";

// Returns the reply text, or null when the AI is off/failing so the caller
// can fall back to the scripted "didn't understand" menu.
const generateReply = async ({ conversation, customerName, phone }) => {
  if (!isEnabled()) return null;
  try {
    const [offers, history] = await Promise.all([buildOffersContext(), loadHistory(conversation._id)]);
    if (!history.length || history[history.length - 1].role !== "user") return null;

    const today = new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
    const system =
      `${SYSTEM_PROMPT}\n\nToday is ${today}.` +
      (customerName ? ` Customer's WhatsApp name: ${customerName}.` : "") +
      `\n\n${offers}`;

    const messages = [{ role: "system", content: system }, ...history];

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let message;
      try {
        message = await callGroq(messages);
      } catch (error) {
        // Tools keep failing — answer from the offers/context we already have.
        if (error.code !== "tool_use_failed") throw error;
        break;
      }
      if (!message) break;
      if (!message.tool_calls?.length) {
        const text = toWhatsappFormat(message.content || "");
        return text || null;
      }
      messages.push({ role: "assistant", content: message.content || "", tool_calls: message.tool_calls });
      for (const call of message.tool_calls) {
        let result;
        try {
          const args = JSON.parse(call.function.arguments || "{}");
          if (call.function.name === "search_products") result = await searchProducts(args);
          else if (call.function.name === "get_my_orders") result = await getMyOrders(args, { phone: phone || conversation.phone });
          else result = { error: "unknown_tool" };
        } catch (err) {
          result = { error: err.message };
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }

    // Out of tool rounds (or tools failing): get a plain answer rather than
    // falling back to the "didn't understand" menu.
    const final = await callGroq(messages, "none");
    const text = toWhatsappFormat(final?.content || "");
    return text || null;
  } catch (error) {
    console.error("WhatsApp AI reply error:", error.message);
    return null;
  }
};

module.exports = { generateReply, isEnabled, getMyOrders };
