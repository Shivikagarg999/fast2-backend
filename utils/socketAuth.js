const jwt = require("jsonwebtoken");

// Socket login check.
// Clients send their normal login token when connecting:
//   io(URL, { auth: { token } })            (JS)
//   OptionBuilder().setAuth({'token': t})   (Flutter)
// The token decides who the socket is (driver / seller / user / admin). Events
// then use that identity instead of the driverId/sellerId the client sends.
//
// SOCKET_AUTH_REQUIRED=true  -> sockets without a valid token can't use
//                               driver/seller/tracking events.
// otherwise (default)        -> old apps without a token keep working, with
//                               extra checks, and a warning is logged.

const isAuthRequired = () => String(process.env.SOCKET_AUTH_REQUIRED).toLowerCase() === "true";
const testToolsEnabled = () => String(process.env.SOCKET_TEST_TOOLS).toLowerCase() === "true";

const readToken = (socket) => {
  const hs = socket.handshake || {};
  let token = hs.auth?.token || hs.query?.token || hs.headers?.authorization || "";
  token = String(token).trim();
  if (token.toLowerCase().startsWith("bearer ")) token = token.slice(7).trim();
  return token || null;
};

async function identifyToken(token) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);

  if (decoded.driverId) {
    const Driver = require("../models/driver");
    const driver = await Driver.findById(decoded.driverId).select("_id").lean();
    return driver ? { type: "driver", id: String(driver._id) } : null;
  }

  if (decoded.id) {
    // Seller, user and admin tokens all carry { id }; ObjectIds are unique
    // across collections, so whichever collection has it is the owner.
    const Seller = require("../models/seller");
    const seller = await Seller.findById(decoded.id).select("_id").lean();
    if (seller) return { type: "seller", id: String(seller._id) };

    const mongoose = require("mongoose");
    const User = mongoose.models.User || require("../models/user");
    const user = await User.findById(decoded.id).select("_id").lean();
    if (user) return { type: "user", id: String(user._id) };

    const Admin = require("../models/admin");
    const admin = await Admin.findById(decoded.id).select("_id isActive").lean();
    if (admin && admin.isActive !== false) return { type: "admin", id: String(admin._id) };
  }
  return null;
}

// io.use() middleware: attaches socket.data.identity (or null).
const socketAuthMiddleware = (log = console.log) => async (socket, next) => {
  socket.data.identity = null;
  const token = readToken(socket);
  if (!token) return next();
  try {
    socket.data.identity = await identifyToken(token);
    if (!socket.data.identity) log(`Socket ${socket.id}: token valid but account not found`, "warn");
  } catch (err) {
    log(`Socket ${socket.id}: bad token (${err.name})`, "warn");
    if (isAuthRequired()) return next(new Error("unauthorized"));
  }
  next();
};

module.exports = { socketAuthMiddleware, identifyToken, isAuthRequired, testToolsEnabled, readToken };
