/**
 * Socket Manager
 * Tracks online driver socket connections and exposes emit helpers.
 *
 * driverSockets: Map<driverId (string) → socketId (string)>
 */

let io = null;
const { socketAuthMiddleware, isAuthRequired, testToolsEnabled } = require('./utils/socketAuth');
const DRIVER_RING_RADIUS_KM = 10;

const normalizePincode = (pincode) => {
    if (pincode == null) return null;
    const normalized = String(pincode).trim();
    return normalized || null;
};

const toValidCoordinate = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number !== 0 ? number : null;
};

const getDistanceKm = (lat1, lng1, lat2, lng2) => {
    const earthRadiusKm = 6371;
    const toRadians = (degree) => degree * Math.PI / 180;
    const dLat = toRadians(lat2 - lat1);
    const dLng = toRadians(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2))
        * Math.sin(dLng / 2) ** 2;
    return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const driverMatchesOrderArea = (driver, orderLat, orderLng, deliveryPincode) => {
    const lat = toValidCoordinate(orderLat);
    const lng = toValidCoordinate(orderLng);

    if (lat != null && lng != null) {
        const driverLat = toValidCoordinate(driver?.workInfo?.currentLocation?.coordinates?.lat);
        const driverLng = toValidCoordinate(driver?.workInfo?.currentLocation?.coordinates?.lng);
        if (driverLat == null || driverLng == null) return false;
        return getDistanceKm(lat, lng, driverLat, driverLng) <= DRIVER_RING_RADIUS_KM;
    }

    const normalizedDeliveryPincode = normalizePincode(deliveryPincode);
    const driverPincode = normalizePincode(driver?.workInfo?.currentPincode);
    return !!normalizedDeliveryPincode && driverPincode === normalizedDeliveryPincode;
};

const getOrderAreaQuery = (lat, lng, pincode) => {
    const query = [];
    const validLat = toValidCoordinate(lat);
    const validLng = toValidCoordinate(lng);
    const normalizedPincode = normalizePincode(pincode);

    if (validLat != null && validLng != null) {
        const deltaLat = DRIVER_RING_RADIUS_KM / 111;
        const deltaLng = DRIVER_RING_RADIUS_KM / (111 * Math.cos(validLat * Math.PI / 180));
        query.push({
            'workInfo.currentLocation.coordinates.lat': { $gte: validLat - deltaLat, $lte: validLat + deltaLat },
            'workInfo.currentLocation.coordinates.lng': { $gte: validLng - deltaLng, $lte: validLng + deltaLng },
        });
    } else if (normalizedPincode) {
        query.push({ 'workInfo.currentPincode': normalizedPincode });
    }

    return query;
};
const driverSockets = new Map();        // driverId → socketId
const sellerSockets = new Map();        // sellerId → socketId
const orderNotifiedDrivers = new Map(); // orderId  → Set<driverId>  (who was rung)
const orderDeclines = new Map();        // orderId  → Set<driverId>  (who declined)

/**
 * Log to terminal + stream to any test clients watching '_testers' room.
 * level: 'info' | 'success' | 'warn' | 'error' | 'event'
 */
const serverLog = (msg, level = 'info') => {
    const prefix = { info: 'ℹ', success: '✅', warn: '⚠️', error: '❌', event: '📡' };
    console.log(`${prefix[level] || 'ℹ'} [SOCKET] ${msg}`);
    if (io) {
        io.to('_testers').emit('server_log', {
            msg,
            level,
            time: new Date().toLocaleTimeString(),
        });
    }
};

exports.serverLog = serverLog;

exports.init = (httpServer) => {
    const { Server } = require('socket.io');
    io = new Server(httpServer, {
        cors: { origin: '*' },
        transports: ['websocket', 'polling'],
    });

    io.use(socketAuthMiddleware(serverLog));

    // Is this socket logged in (token checked at connect)?
    const isAuthedSocket = (socketId) => !!io.sockets.sockets.get(socketId)?.data?.identity;

    io.on('connection', (socket) => {
        const identity = socket.data.identity;
        serverLog(`New socket connected: ${socket.id}${identity ? ` (${identity.type} ${identity.id})` : ' (no token)'}`, 'info');

        // Which driver/seller this socket may act as. With a token it is always
        // the token's account; a different claimed id is refused. Without a token
        // (old app builds) the claimed id is accepted only while
        // SOCKET_AUTH_REQUIRED is off.
        const actorId = (type, claimedId, eventName) => {
            const claimed = claimedId ? String(claimedId) : null;
            if (identity) {
                if (identity.type !== type) {
                    serverLog(`${eventName} refused: socket is ${identity.type}, not ${type}`, 'warn');
                    socket.emit('auth_error', { event: eventName, message: 'Not allowed for this account' });
                    return null;
                }
                if (claimed && claimed !== identity.id) {
                    serverLog(`${eventName} refused: ${type} ${identity.id} claimed to be ${claimed}`, 'warn');
                    socket.emit('auth_error', { event: eventName, message: 'ID does not match login' });
                    return null;
                }
                return identity.id;
            }
            if (isAuthRequired()) {
                socket.emit('auth_error', { event: eventName, message: 'Login token required' });
                return null;
            }
            if (claimed) serverLog(`${eventName} from ${type} ${claimed} without token (old app?)`, 'warn');
            return claimed;
        };

        // Test tools (live server logs, online driver list) only for admins,
        // or for everyone when SOCKET_TEST_TOOLS=true (local testing).
        const canUseTestTools = () => testToolsEnabled() || identity?.type === 'admin';

        // Test client joins _testers room to receive server logs
        socket.on('join_testers', () => {
            if (!canUseTestTools()) {
                socket.emit('auth_error', { event: 'join_testers', message: 'Not allowed' });
                return;
            }
            socket.join('_testers');
            serverLog(`Test client joined logger room (socket: ${socket.id})`, 'success');
            socket.emit('server_log', {
                msg: `Connected to log stream. Socket-online drivers: ${driverSockets.size}`,
                level: 'success',
                time: new Date().toLocaleTimeString(),
            });
            const snapshot = [...driverSockets.entries()].map(([d, s]) => `${d} → ${s}`);
            socket.emit('server_log', {
                msg: `Socket map: [${snapshot.join(' | ') || 'none'}]`,
                level: 'info',
                time: new Date().toLocaleTimeString(),
            });
        });

        socket.on('get_online_drivers', async () => {
            if (!canUseTestTools()) {
                socket.emit('online_drivers_list', []);
                return;
            }
            try {
                const Driver = require('./models/driver');
                const drivers = await Driver.find({
                    'workInfo.status': 'approved',
                    'workInfo.availability': 'online',
                }).select('_id personalInfo.name auth.fcmToken').lean();

                const list = drivers.map(d => ({
                    id: String(d._id),
                    name: d.personalInfo?.name || 'Unknown',
                    socketConnected: driverSockets.has(String(d._id)),
                    hasFcmToken: !!d.auth?.fcmToken,
                }));

                socket.emit('online_drivers_list', list);
            } catch (err) {
                socket.emit('online_drivers_list', []);
            } 
        });

        socket.on('driver_online', async (data) => {
            const driverId = actorId('driver', typeof data === 'string' ? data : data?.driverId, 'driver_online');
            const pincode  = normalizePincode(typeof data === 'object' ? data?.pincode : null);
            if (!driverId) return;

            // A socket without a token can never take over a logged-in driver's connection
            const existingSid = driverSockets.get(String(driverId));
            if (!identity && existingSid && existingSid !== socket.id && isAuthedSocket(existingSid)) {
                serverLog(`driver_online for ${driverId} without token ignored — driver already connected with login`, 'warn');
                socket.emit('auth_error', { event: 'driver_online', message: 'Login token required' });
                return;
            }

            driverSockets.set(String(driverId), socket.id);
            serverLog(`Driver ${driverId} is now ONLINE (socket: ${socket.id}) | Total online: ${driverSockets.size}`, 'success');

            const Driver = require('./models/driver');

            let effectivePincode = pincode;
            if (pincode) {
                try {
                    await Driver.findByIdAndUpdate(driverId, { 'workInfo.currentPincode': pincode });
                    serverLog(`Driver ${driverId} pincode saved: ${pincode}`, 'info');
                } catch (err) {
                    serverLog(`Error saving pincode for driver ${driverId}: ${err.message}`, 'error');
                }
            }

            let driverLat = null, driverLng = null;
            try {
                const d = await Driver.findById(driverId)
                    .select('workInfo.currentLocation.coordinates workInfo.currentPincode')
                    .lean();
                if (!effectivePincode) effectivePincode = normalizePincode(d?.workInfo?.currentPincode);
                const coords = d?.workInfo?.currentLocation?.coordinates;
                const currentLat = toValidCoordinate(coords?.lat);
                const currentLng = toValidCoordinate(coords?.lng);
                if (currentLat != null && currentLng != null) {
                    driverLat = currentLat;
                    driverLng = currentLng;
                }
            } catch (_) {}

            // Send only recent unassigned pending orders (last 30 minutes) the driver may have missed
            try {
                const Order = require('./models/order');
                const since = new Date(Date.now() - 30 * 60 * 1000);

                const orderFilter = {
                    // COD orders start "pending", paid online orders "confirmed"
                    status: { $in: ['pending', 'confirmed'] },
                    $nor: [{ paymentMethod: 'online', paymentStatus: { $ne: 'paid' } }],
                    driver: null,
                    createdAt: { $gte: since },
                    declinedByDrivers: { $ne: driverId },
                };

                const orderAreaQuery = [];

                if (effectivePincode) {
                    orderAreaQuery.push({ 'shippingAddress.pinCode': effectivePincode });
                }

                if (driverLat != null && driverLng != null) {
                    const deltaLat = DRIVER_RING_RADIUS_KM / 111;
                    const deltaLng = DRIVER_RING_RADIUS_KM / (111 * Math.cos(driverLat * Math.PI / 180));
                    orderAreaQuery.push({
                        'shippingAddress.lat': { $gte: driverLat - deltaLat, $lte: driverLat + deltaLat },
                        'shippingAddress.lng': { $gte: driverLng - deltaLng, $lte: driverLng + deltaLng },
                    });
                }

                if (orderAreaQuery.length) {
                    orderFilter.$or = orderAreaQuery;
                } else {
                    // No location and no pincode — skip to avoid ringing for all orders everywhere
                    serverLog(`Driver ${driverId} reconnected — no location/pincode, skipping missed orders`, 'warn');
                    return;
                }

                const pendingOrders = (await Order.find(orderFilter)
                    .select('_id orderId shippingAddress.lat shippingAddress.lng shippingAddress.pinCode')
                    .lean())
                    .filter(order => {
                        const orderPincode = normalizePincode(order.shippingAddress?.pinCode);
                        if (effectivePincode && orderPincode === effectivePincode) return true;

                        const orderLat = toValidCoordinate(order.shippingAddress?.lat);
                        const orderLng = toValidCoordinate(order.shippingAddress?.lng);
                        return orderLat != null
                            && orderLng != null
                            && driverLat != null
                            && driverLng != null
                            && getDistanceKm(driverLat, driverLng, orderLat, orderLng) <= DRIVER_RING_RADIUS_KM;
                    });

                if (pendingOrders.length) {
                    serverLog(`Driver ${driverId} reconnected — pushing ${pendingOrders.length} recent pending order(s)`, 'warn');
                    for (const order of pendingOrders) {
                        socket.emit('new_order', {
                            orderId: String(order._id),
                            orderCustomId: String(order.orderId),
                            pincode: normalizePincode(order.shippingAddress?.pinCode),
                        });
                        serverLog(`  ↳ Sent missed order ${order.orderId} to driver ${driverId}`, 'event');
                    }
                } else {
                    serverLog(`Driver ${driverId} reconnected — no recent pending orders`, 'info');
                }
            } catch (err) {
                serverLog(`Error fetching pending orders on reconnect: ${err.message}`, 'error');
            }
        });

        // Seller's dashboard registers itself to receive live "new order" events (for auto-print)
        socket.on('seller_online', async (data) => {
            const sellerId = actorId('seller', typeof data === 'string' ? data : data?.sellerId, 'seller_online');
            if (!sellerId) return;

            const existingSid = sellerSockets.get(String(sellerId));
            if (!identity && existingSid && existingSid !== socket.id && isAuthedSocket(existingSid)) {
                serverLog(`seller_online for ${sellerId} without token ignored — seller already connected with login`, 'warn');
                socket.emit('auth_error', { event: 'seller_online', message: 'Login token required' });
                return;
            }

            sellerSockets.set(String(sellerId), socket.id);
            serverLog(`Seller ${sellerId} is now ONLINE (socket: ${socket.id}) | Total online: ${sellerSockets.size}`, 'success');

            try {
                const Order = require('./models/order');
                const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
                const recentOrders = await Order.find({
                    seller: sellerId,
                    status: { $in: ['pending', 'confirmed'] },
                    createdAt: { $gte: since },
                })
                    .select('_id orderId')
                    .sort({ createdAt: -1 })
                    .limit(5)
                    .lean();

                if (recentOrders.length) {
                    serverLog(`Seller ${sellerId} reconnected — pushing ${recentOrders.length} recent order(s)`, 'warn');
                    for (const order of recentOrders) {
                        socket.emit('new_order_seller', {
                            orderId: String(order._id),
                            orderCustomId: String(order.orderId),
                        });
                        serverLog(`  ↳ Sent missed seller order ${order.orderId} to seller ${sellerId}`, 'event');
                    }
                }
            } catch (err) {
                serverLog(`Error fetching seller pending orders on reconnect: ${err.message}`, 'error');
            }
        });

        // Driver declines an order → stop ringing on their phone; track all-declined fallback
        socket.on('decline_order', ({ orderId, driverId: claimedDriverId } = {}) => {
            const driverId = actorId('driver', claimedDriverId, 'decline_order');
            if (!driverId || !orderId) return;
            // Without a token, only the socket registered for this driver may decline for them
            if (!identity && driverSockets.get(String(driverId)) !== socket.id) {
                serverLog(`decline_order for ${driverId} ignored — not this driver's socket`, 'warn');
                return;
            }
            socket.emit('stop_ringing', { orderId });
            serverLog(`Driver ${driverId} DECLINED order ${orderId}`, 'warn');
            exports.recordDecline(String(orderId), String(driverId));
        });

        // Driver sends real-time location update while on delivery
        socket.on('update_driver_location', async ({ driverId: claimedDriverId, orderId, lat, lng } = {}) => {
            const driverId = actorId('driver', claimedDriverId, 'update_driver_location');
            if (!driverId || !lat || !lng) return;
            // Without a token, only the socket registered for this driver may move them
            if (!identity && driverSockets.get(String(driverId)) !== socket.id) {
                serverLog(`update_driver_location for ${driverId} ignored — not this driver's socket`, 'warn');
                return;
            }

            try {
                const Driver = require('./models/driver');
                const mongoose = require('mongoose');

                // Persist location to DB
                await Driver.findByIdAndUpdate(driverId, {
                    'workInfo.currentLocation.coordinates.lat': lat,
                    'workInfo.currentLocation.coordinates.lng': lng,
                    'workInfo.currentLocation.lastUpdated': new Date(),
                });

                // Resolve orderId to the GMK001 custom ID so the room key always matches
                let canonicalOrderId = null;
                if (orderId) {
                    const Order = require('./models/order');
                    const query = mongoose.Types.ObjectId.isValid(orderId)
                        ? { $or: [{ _id: orderId }, { orderId }] }
                        : { orderId };
                    const order = await Order.findOne(query).select('orderId driver').lean();
                    // Only the driver assigned to the order may broadcast its location
                    canonicalOrderId = order && String(order.driver) === String(driverId) ? order.orderId : null;
                } else {
                    // Fall back to the driver's current order in DB
                    const driver = await Driver.findById(driverId).select('workInfo.currentOrder').lean();
                    if (driver?.workInfo?.currentOrder) {
                        const Order = require('./models/order');
                        const order = await Order.findById(driver.workInfo.currentOrder).select('orderId').lean();
                        canonicalOrderId = order?.orderId || null;
                    }
                }

                if (canonicalOrderId) {
                    const payload = { driverId: String(driverId), orderId: canonicalOrderId, lat, lng, timestamp: Date.now() };
                    io.to(`order_${canonicalOrderId}`).emit('driver_location', payload);
                    serverLog(`Location update for order ${canonicalOrderId}: lat=${lat} lng=${lng}`, 'event');
                }
            } catch (err) {
                serverLog(`update_driver_location error: ${err.message}`, 'error');
            }
        });

        // Customer joins an order-tracking room to receive driver location updates
        socket.on('track_order', async ({ orderId, userId } = {}) => {
            if (!orderId) return;
            try {
                const Order = require('./models/order');
                const Driver = require('./models/driver');
                const mongoose = require('mongoose');
                const query = mongoose.Types.ObjectId.isValid(orderId) && String(orderId).length === 24
                    ? { $or: [{ _id: orderId }, { orderId: String(orderId) }] }
                    : { orderId: String(orderId) };
                const order = await Order.findOne(query).select('orderId driver status user').lean();
                if (!order) {
                    socket.emit('track_error', { orderId, message: 'Order not found' });
                    return;
                }

                // Only the customer who placed the order (or an admin) may watch the driver
                let allowed = false;
                if (identity?.type === 'admin') allowed = true;
                else if (identity?.type === 'user') allowed = String(order.user) === identity.id;
                else if (!identity && !isAuthRequired()) allowed = !!userId && String(order.user) === String(userId);
                if (!allowed) {
                    serverLog(`track_order ${order.orderId} refused for socket ${socket.id}`, 'warn');
                    socket.emit('track_error', { orderId, message: 'Not allowed to track this order' });
                    return;
                }
                if (['delivered', 'cancelled'].includes(order.status)) {
                    socket.emit('track_error', { orderId, message: `Order is ${order.status}` });
                    return;
                }

                socket.join(`order_${order.orderId}`);
                serverLog(`Socket ${socket.id} (${identity ? identity.type + ' ' + identity.id : 'user ' + userId}) tracking order ${order.orderId}`, 'info');

                // Immediately send current driver location from DB if available
                if (order.driver) {
                    const driver = await Driver.findById(order.driver)
                        .select('workInfo.currentLocation').lean();
                    const loc = driver?.workInfo?.currentLocation;
                    if (loc?.coordinates?.lat) {
                        socket.emit('driver_location', {
                            driverId: String(order.driver),
                            orderId: String(order.orderId),
                            lat: loc.coordinates.lat,
                            lng: loc.coordinates.lng,
                            timestamp: loc.lastUpdated ? new Date(loc.lastUpdated).getTime() : Date.now(),
                        });
                    }
                }
            } catch (err) {
                serverLog(`track_order DB lookup error: ${err.message}`, 'error');
            }
        });

        // Customer stops tracking
        socket.on('stop_tracking', ({ orderId } = {}) => {
            if (!orderId) return;
            socket.leave(`order_${orderId}`);
            serverLog(`Socket ${socket.id} stopped tracking order ${orderId}`, 'info');
        });

        socket.on('disconnect', (reason) => {
            for (const [driverId, sid] of driverSockets.entries()) {
                if (sid === socket.id) {
                    driverSockets.delete(driverId);
                    serverLog(`Driver ${driverId} DISCONNECTED (${reason}) | Total online: ${driverSockets.size}`, 'warn');
                    break;
                }
            }
            for (const [sellerId, sid] of sellerSockets.entries()) {
                if (sid === socket.id) {
                    sellerSockets.delete(sellerId);
                    serverLog(`Seller ${sellerId} DISCONNECTED (${reason}) | Total online: ${sellerSockets.size}`, 'warn');
                    break;
                }
            }
        });
    });

    return io;
};

exports.getIo = () => io;

/**
 * Emit a new order event to online drivers within 10 km of the delivery location.
 * Falls back to pincode match if lat/lng unavailable, or all online drivers if neither provided.
 */
exports.emitNewOrder = async (orderId, orderCustomId, lat = null, lng = null, deliveryPincode = null) => {
    if (!io) return;

    serverLog(`[DEBUG] emitNewOrder called — order=${orderCustomId} lat=${lat} lng=${lng} pincode=${deliveryPincode}`, 'info');

    const payload = {
        orderId: String(orderId),
        orderCustomId: String(orderCustomId),
        pincode: deliveryPincode ? String(deliveryPincode) : null,
    };

    try {
        const Driver = require('./models/driver');

        const driverFilter = {
            'workInfo.status': 'approved',
            'workInfo.availability': 'online',
        };

        const areaQuery = getOrderAreaQuery(lat, lng, deliveryPincode);
        if (!areaQuery.length) {
            serverLog(`New order ${orderCustomId} — no lat/lng or pincode, skipping driver ring`, 'warn');
            io.to('_testers').emit('tester_new_order', payload);
            return;
        }

        driverFilter.$or = areaQuery;
        const onlineDriverIds = (await Driver.find(driverFilter)
            .select('_id workInfo.currentLocation.coordinates workInfo.currentPincode')
            .lean())
            .filter(driver => driverMatchesOrderArea(driver, lat, lng, deliveryPincode));

        if (!onlineDriverIds.length) {
            serverLog(`New order ${orderCustomId} — no matching drivers (pincode or exact 10km radius)`, 'warn');
            io.to('_testers').emit('tester_new_order', payload);
            return;
        }

        serverLog(`New order ${orderCustomId} — ${onlineDriverIds.length} driver(s) matched (pincode or exact 10km radius)`, 'event');

        let socketSent = 0, noSocket = 0;
        for (const { _id } of onlineDriverIds) {
            const socketId = driverSockets.get(String(_id));
            if (socketId) {
                io.to(socketId).emit('new_order', payload);
                serverLog(`  ↳ socket → driver ${_id}`, 'success');
                socketSent++;
            } else {
                serverLog(`  ↳ no socket → driver ${_id} (FCM only)`, 'warn');
                noSocket++;
            }
        }

        // Track which drivers were notified so we can detect all-declined
        const notified = new Set(onlineDriverIds.map(d => String(d._id)));
        orderNotifiedDrivers.set(String(orderId), notified);
        orderDeclines.set(String(orderId), new Set());

        serverLog(`new_order done — socket: ${socketSent}, FCM-only: ${noSocket}`, 'info');
    } catch (err) {
        serverLog(`emitNewOrder error: ${err.message}`, 'error');
    }

    // Always push to test clients regardless of DB status
    io.to('_testers').emit('tester_new_order', payload);
};

/**
 * Push a live "new order" event straight to a seller's dashboard socket (if connected),
 * so it can fetch + auto-print the invoice without the seller having to refresh.
 */
exports.emitNewOrderToSeller = (sellerId, orderId, orderCustomId) => {
    if (!io || !sellerId) return;

    const socketId = sellerSockets.get(String(sellerId));
    const payload = { orderId: String(orderId), orderCustomId: String(orderCustomId) };

    if (socketId) {
        io.to(socketId).emit('new_order_seller', payload);
        serverLog(`new_order_seller → seller ${sellerId} (order ${orderCustomId})`, 'event');
    } else {
        serverLog(`Seller ${sellerId} not connected — skipped new_order_seller for order ${orderCustomId}`, 'warn');
    }
};

/**
 * Record a driver's decline for an order.
 * If every notified driver has declined, fire the all_drivers_declined fallback.
 * Also exported so the HTTP decline endpoint can call it.
 */
exports.recordDecline = (orderId, driverId) => {
    // Persisted to the order itself (not just this in-memory map, which is wiped
    // on every server restart/deploy) so a decline is never forgotten — going
    // offline/online again must never re-ring an order this driver turned down.
    try {
        const Order = require('./models/order');
        Order.findByIdAndUpdate(orderId, { $addToSet: { declinedByDrivers: driverId } })
            .catch(err => serverLog(`Persist decline error for order ${orderId}: ${err.message}`, 'error'));
    } catch (err) {
        serverLog(`Persist decline error for order ${orderId}: ${err.message}`, 'error');
    }

    const notified = orderNotifiedDrivers.get(orderId);
    const declines = orderDeclines.get(orderId);

    if (!notified || !declines) return;
    if (!notified.has(driverId)) return; // driver wasn't notified for this order, ignore

    declines.add(driverId);

    serverLog(`Order ${orderId}: ${declines.size}/${notified.size} driver(s) declined`, 'warn');

    if (declines.size >= notified.size) {
        serverLog(`Order ${orderId}: ALL drivers declined — triggering fallback`, 'error');

        if (io) {
            // Notify admin room and test clients
            io.to('_admin').emit('all_drivers_declined', { orderId });
            io.to('_testers').emit('all_drivers_declined', { orderId });
        }

        // Clean up tracking maps
        orderNotifiedDrivers.delete(orderId);
        orderDeclines.delete(orderId);

        // Optional: FCM to admin (wire up if you have an admin FCM token)
        // notifyAdmin('No drivers available', `Order ${orderId} was declined by all drivers.`);
    }
};

/**
 * Emit order_taken to all drivers EXCEPT the one who accepted.
 * Their phones should stop ringing.
 */
exports.emitOrderTaken = async (acceptedByDriverId, orderId, orderCustomId) => {
    if (!io) return;

    // Clear decline tracking — order is now assigned
    orderNotifiedDrivers.delete(String(orderId));
    orderDeclines.delete(String(orderId));

    const takenPayload = { orderId: String(orderId), orderCustomId: String(orderCustomId) };
    const stopPayload  = { orderId: String(orderId) };

    try {
        const Driver = require('./models/driver');

        // Notify all other approved+online drivers
        const onlineDriverIds = await Driver.find({
            'workInfo.status': 'approved',
            'workInfo.availability': 'online',
            _id: { $ne: acceptedByDriverId },
        }).select('_id').lean();

        serverLog(`Order ${orderCustomId} ACCEPTED by driver ${acceptedByDriverId} — notifying ${onlineDriverIds.length} other driver(s)`, 'event');

        let socketSent = 0, noSocket = 0;
        for (const { _id } of onlineDriverIds) {
            const socketId = driverSockets.get(String(_id));
            if (socketId) {
                io.to(socketId).emit('order_taken', takenPayload);
                serverLog(`  ↳ order_taken → driver ${_id}`, 'warn');
                socketSent++;
            } else {
                serverLog(`  ↳ no socket → driver ${_id} (FCM will handle)`, 'warn');
                noSocket++;
            }
        }

        serverLog(`order_taken done — socket: ${socketSent}, FCM-only: ${noSocket}`, 'success');
    } catch (err) {
        serverLog(`emitOrderTaken error: ${err.message}`, 'error');
    }

    // Stop ringing on the accepting driver's phone
    const acceptedSocketId = driverSockets.get(String(acceptedByDriverId));
    if (acceptedSocketId) {
        io.to(acceptedSocketId).emit('stop_ringing', stopPayload);
        serverLog(`  ↳ stop_ringing → accepting driver ${acceptedByDriverId}`, 'info');
    } else {
        serverLog(`  ↳ Accepting driver ${acceptedByDriverId} not on socket`, 'warn');
    }

    // Also push to test clients
    io.to('_testers').emit('order_taken', takenPayload);
};
