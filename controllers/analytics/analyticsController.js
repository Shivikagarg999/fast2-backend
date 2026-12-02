const mongoose = require('mongoose');
const AnalyticsEvent = require('../../models/analyticsEvent');
const Product = require('../../models/product');
const Category = require('../../models/category');
const googleAnalytics = require('../../utils/googleAnalyticsClient');

const ALLOWED_EVENTS = new Set([
    'page_view',
    'product_view',
    'product_click',
    'category_click',
    'subcategory_click',
    'add_to_cart',
    'search',
    'location_set',
    'login_page_view',
    'login_popup_shown',
    'login_popup_submit',
    'login_success',
    'checkout_start',
    'order_placed',
    'offer_popup_shown',
    'offer_popup_cta_click',
    'app_install',
    'app_open',
    'session_end'
]);

const MAX_BATCH = 20;
const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const isUuidLike = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);

// Keeps meta small and flat: string/number/boolean values only.
const sanitizeMeta = (meta) => {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
    const clean = {};
    for (const [key, value] of Object.entries(meta).slice(0, 8)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(key)) continue;
        if (typeof value === 'string') clean[key] = value.slice(0, 200);
        else if (typeof value === 'number' || typeof value === 'boolean') clean[key] = value;
    }
    return clean;
};

exports.trackEvents = async (req, res) => {
    try {
        const { visitorId, sessionId, device, isLoggedIn, referrer, events, location, platform } = req.body || {};
        const pincode = String(location?.pincode || '').replace(/\D/g, '').slice(0, 6);
        const area = clip(location?.area, 80);
        const lat = Number(location?.lat);
        const lng = Number(location?.lng);
        const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

        if (!isUuidLike(visitorId) || !isUuidLike(sessionId) || !Array.isArray(events)) {
            return res.status(400).json({ success: false });
        }

        const docs = events
            .slice(0, MAX_BATCH)
            .filter((item) => item && ALLOWED_EVENTS.has(item.event))
            .map((item) => ({
                visitorId,
                sessionId,
                event: item.event,
                path: clip(item.path, 300),
                meta: sanitizeMeta(item.meta),
                device: ['mobile', 'tablet', 'desktop'].includes(device) ? device : 'desktop',
                platform: platform === 'app' ? 'app' : 'web',
                isLoggedIn: !!isLoggedIn,
                referrer: clip(referrer, 200),
                pincode,
                area,
                ...(hasCoords ? { lat, lng } : {})
            }));

        if (docs.length) {
            await AnalyticsEvent.insertMany(docs, { ordered: false });
        }

        // Nothing useful to return; 202 keeps beacon/fetch callers simple.
        return res.status(202).json({ success: true });
    } catch (error) {
        console.error('Analytics track error:', error);
        return res.status(500).json({ success: false });
    }
};

const parseRange = (query) => {
    const days = Math.min(Math.max(parseInt(query.days, 10) || 7, 1), 90);
    const to = new Date();
    const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
    return { from, to, days };
};

// Funnel steps in the order a customer moves through the site/app.
// The app never fires page_view/login_page_view (it has no concept of
// "pages"), so it gets its own funnel instead of showing permanently-zero
// website-only steps.
const WEB_FUNNEL_STEPS = [
    { key: 'visited', label: 'Visited website', event: 'page_view' },
    { key: 'product_view', label: 'Viewed a product', event: 'product_view' },
    { key: 'add_to_cart', label: 'Added to cart', event: 'add_to_cart' },
    { key: 'login_page_view', label: 'Opened login page', event: 'login_page_view' },
    { key: 'login_success', label: 'Logged in', event: 'login_success' },
    { key: 'checkout_start', label: 'Reached checkout', event: 'checkout_start' },
    { key: 'order_placed', label: 'Order placed', event: 'order_placed' }
];
const APP_FUNNEL_STEPS = [
    { key: 'visited', label: 'Opened the app', event: 'app_open' },
    { key: 'product_view', label: 'Viewed a product', event: 'product_view' },
    { key: 'add_to_cart', label: 'Added to cart', event: 'add_to_cart' },
    { key: 'login_success', label: 'Logged in', event: 'login_success' },
    { key: 'checkout_start', label: 'Reached checkout', event: 'checkout_start' },
    { key: 'order_placed', label: 'Order placed', event: 'order_placed' }
];

exports.getSummary = async (req, res) => {
    try {
        const { from, to, days } = parseRange(req.query);
        const match = { createdAt: { $gte: from, $lte: to } };
        // 'app' matches app-tagged events only; 'web' matches web + any older
        // event stored before the platform field existed (those default to web).
        const platformFilter = req.query.platform;
        if (platformFilter === 'app') match.platform = 'app';
        else if (platformFilter === 'web') match.platform = { $ne: 'app' };
        const isAppOnly = platformFilter === 'app';
        const dailyEvent = isAppOnly ? 'app_open' : 'page_view';

        const [
            perEvent,
            totals,
            daily,
            topPages,
            topProductRefs,
            topCategoryRefs,
            topSearches,
            devices,
            locations,
            platforms,
            installTrend,
            sessionDuration
        ] = await Promise.all([
            // total count + unique visitors per event
            AnalyticsEvent.aggregate([
                { $match: match },
                { $group: { _id: { event: '$event', visitor: '$visitorId' }, count: { $sum: 1 } } },
                { $group: { _id: '$_id.event', total: { $sum: '$count' }, visitors: { $sum: 1 } } }
            ]),
            AnalyticsEvent.aggregate([
                { $match: match },
                {
                    $group: {
                        _id: null,
                        visitors: { $addToSet: '$visitorId' },
                        sessions: { $addToSet: '$sessionId' },
                        loggedInVisitors: { $addToSet: { $cond: ['$isLoggedIn', '$visitorId', '$$REMOVE'] } }
                    }
                },
                {
                    $project: {
                        visitors: { $size: '$visitors' },
                        sessions: { $size: '$sessions' },
                        loggedInVisitors: { $size: '$loggedInVisitors' }
                    }
                }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, event: dailyEvent } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
                        pageViews: { $sum: 1 },
                        visitors: { $addToSet: '$visitorId' }
                    }
                },
                { $project: { _id: 0, date: '$_id', pageViews: 1, visitors: { $size: '$visitors' } } },
                { $sort: { date: 1 } }
            ]),
            isAppOnly ? Promise.resolve([]) : AnalyticsEvent.aggregate([
                { $match: { ...match, event: 'page_view' } },
                { $group: { _id: '$path', views: { $sum: 1 }, visitors: { $addToSet: '$visitorId' } } },
                { $project: { _id: 0, path: '$_id', views: 1, visitors: { $size: '$visitors' } } },
                { $sort: { views: -1 } },
                { $limit: 10 }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, event: { $in: ['product_click', 'product_view'] }, 'meta.ref': { $exists: true } } },
                { $group: { _id: '$meta.ref', clicks: { $sum: 1 }, visitors: { $addToSet: '$visitorId' } } },
                { $project: { _id: 0, ref: '$_id', clicks: 1, visitors: { $size: '$visitors' } } },
                { $sort: { clicks: -1 } },
                { $limit: 10 }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, event: 'category_click', 'meta.ref': { $exists: true } } },
                { $group: { _id: '$meta.ref', clicks: { $sum: 1 } } },
                { $project: { _id: 0, ref: '$_id', clicks: 1 } },
                { $sort: { clicks: -1 } },
                { $limit: 10 }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, event: 'search', 'meta.query': { $exists: true, $ne: '' } } },
                { $group: { _id: { $toLower: '$meta.query' }, searches: { $sum: 1 } } },
                { $project: { _id: 0, query: '$_id', searches: 1 } },
                { $sort: { searches: -1 } },
                { $limit: 10 }
            ]),
            AnalyticsEvent.aggregate([
                { $match: match },
                { $group: { _id: '$device', visitors: { $addToSet: '$visitorId' } } },
                { $project: { _id: 0, device: '$_id', visitors: { $size: '$visitors' } } }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, pincode: { $exists: true, $ne: '' } } },
                { $group: { _id: { pincode: '$pincode', area: '$area' }, visitors: { $addToSet: '$visitorId' } } },
                { $project: { _id: 0, pincode: '$_id.pincode', area: '$_id.area', visitors: { $size: '$visitors' } } },
                { $sort: { visitors: -1 } },
                { $limit: 20 }
            ]),
            AnalyticsEvent.aggregate([
                { $match: match },
                { $group: { _id: { $cond: [{ $eq: ['$platform', 'app'] }, 'app', 'web'] }, visitors: { $addToSet: '$visitorId' } } },
                { $project: { _id: 0, platform: '$_id', visitors: { $size: '$visitors' } } }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, event: 'app_install' } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
                        installs: { $sum: 1 }
                    }
                },
                { $project: { _id: 0, date: '$_id', installs: 1 } },
                { $sort: { date: 1 } }
            ]),
            AnalyticsEvent.aggregate([
                { $match: { ...match, event: 'session_end', 'meta.duration': { $type: 'number' } } },
                { $group: { _id: null, avgDuration: { $avg: '$meta.duration' }, sessions: { $sum: 1 } } }
            ])
        ]);

        const eventStats = Object.fromEntries(perEvent.map((row) => [row._id, { total: row.total, visitors: row.visitors }]));
        const stat = (event) => eventStats[event] || { total: 0, visitors: 0 };

        const funnelSteps = isAppOnly ? APP_FUNNEL_STEPS : WEB_FUNNEL_STEPS;
        const funnel = funnelSteps.map((step) => ({
            key: step.key,
            label: step.label,
            visitors: stat(step.event).visitors,
            events: stat(step.event).total
        }));

        // Product names: refs are either a Mongo id or a slug (from the product URL).
        const productRefs = topProductRefs.map((row) => row.ref);
        const objectIds = productRefs.filter((ref) => mongoose.Types.ObjectId.isValid(ref));
        const products = productRefs.length
            ? await Product.find({ $or: [{ _id: { $in: objectIds } }, { slug: { $in: productRefs } }] })
                .select('name slug').lean()
            : [];
        const productName = (ref) => {
            const found = products.find((p) => String(p._id) === ref || p.slug === ref);
            return found?.name || ref;
        };

        // Category names: same pattern as products - refs are either a Mongo id or a slug.
        const categoryRefs = topCategoryRefs.map((row) => row.ref);
        const categoryObjectIds = categoryRefs.filter((ref) => mongoose.Types.ObjectId.isValid(ref));
        const categories = categoryRefs.length
            ? await Category.find({ $or: [{ _id: { $in: categoryObjectIds } }, { slug: { $in: categoryRefs } }] })
                .select('name slug').lean()
            : [];
        const categoryName = (ref) => {
            const found = categories.find((c) => String(c._id) === ref || c.slug === ref);
            return found?.name || ref;
        };

        return res.status(200).json({
            success: true,
            range: { from, to, days },
            platformFilter: isAppOnly ? 'app' : (platformFilter === 'web' ? 'web' : 'all'),
            totals: {
                visitors: totals[0]?.visitors || 0,
                sessions: totals[0]?.sessions || 0,
                loggedInVisitors: totals[0]?.loggedInVisitors || 0,
                pageViews: stat(dailyEvent).total,
                productClicks: stat('product_click').total,
                productClickVisitors: stat('product_click').visitors,
                addToCart: stat('add_to_cart').total,
                loginPageVisitors: stat('login_page_view').visitors,
                loginSuccess: stat('login_success').visitors,
                ordersPlaced: stat('order_placed').total,
                appInstalls: stat('app_install').total,
                appOpens: stat('app_open').total,
                avgSessionDurationSec: Math.round(sessionDuration[0]?.avgDuration || 0)
            },
            platforms,
            installTrend,
            funnel,
            daily,
            topPages,
            topProducts: topProductRefs.map((row) => ({ name: productName(row.ref), ref: row.ref, clicks: row.clicks, visitors: row.visitors })),
            topCategories: topCategoryRefs.map((row) => ({ name: categoryName(row.ref), ref: row.ref, clicks: row.clicks })),
            topSearches,
            devices,
            locations,
            popups: {
                loginPopupShown: stat('login_popup_shown').visitors,
                loginPopupSubmitted: stat('login_popup_submit').visitors,
                offerPopupShown: stat('offer_popup_shown').visitors,
                offerPopupClicked: stat('offer_popup_cta_click').visitors
            }
        });
    } catch (error) {
        console.error('Analytics summary error:', error);
        return res.status(500).json({ success: false, message: 'Failed to load analytics' });
    }
};

// Real Firebase Analytics (GA4) data, pulled live from Google's Analytics Data
// API — a separate data source from our own AnalyticsEvent collection above.
exports.getFirebaseEventSummary = async (req, res) => {
    try {
        if (!googleAnalytics.isConfigured()) {
            return res.status(200).json({
                success: true,
                configured: false,
                message: 'Firebase Analytics is not connected yet — add GA4_PROPERTY_ID to .env and grant the Firebase service account Viewer access on the GA4 property.'
            });
        }

        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
        const data = await googleAnalytics.getEventSummary(days);
        return res.status(200).json({ success: true, configured: true, days, ...data });
    } catch (error) {
        console.error('Firebase Analytics summary error:', error.message);
        return res.status(500).json({ success: false, configured: true, message: 'Failed to load Firebase Analytics data' });
    }
};

// "Live" activity map: one marker per visitor, at their last known location,
// for anyone with an event in the last few minutes. Not true continuous GPS
// tracking — it's the visitor's last-saved delivery location, refreshed each
// time they're active. No extra permission or battery cost on the app side.
exports.getLiveUsers = async (req, res) => {
    try {
        const minutes = Math.min(Math.max(parseInt(req.query.minutes, 10) || 5, 1), 60);
        const since = new Date(Date.now() - minutes * 60 * 1000);
        const platformFilter = req.query.platform === 'web' ? { $ne: 'app' } : 'app';

        const rows = await AnalyticsEvent.aggregate([
            {
                $match: {
                    createdAt: { $gte: since },
                    platform: platformFilter,
                    lat: { $exists: true },
                    lng: { $exists: true }
                }
            },
            { $sort: { createdAt: -1 } },
            {
                $group: {
                    _id: '$visitorId',
                    lat: { $first: '$lat' },
                    lng: { $first: '$lng' },
                    event: { $first: '$event' },
                    pincode: { $first: '$pincode' },
                    area: { $first: '$area' },
                    lastSeen: { $first: '$createdAt' }
                }
            },
            { $limit: 500 },
            {
                $project: {
                    _id: 0,
                    visitorId: '$_id',
                    lat: 1,
                    lng: 1,
                    event: 1,
                    pincode: 1,
                    area: 1,
                    lastSeen: 1
                }
            }
        ]);

        return res.status(200).json({ success: true, minutes, count: rows.length, users: rows });
    } catch (error) {
        console.error('Live users error:', error.message);
        return res.status(500).json({ success: false, message: 'Failed to load live users' });
    }
};
