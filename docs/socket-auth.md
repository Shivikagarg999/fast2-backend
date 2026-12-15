# Socket login (driver app)

The socket server now checks who is connected using the normal login token.
Send the driver's JWT (the same one used for API calls) when connecting.

## What to change

Flutter (`socket_io_client`):

```dart
final socket = io.io(
  'https://api.gmkart.com',
  io.OptionBuilder()
      .setTransports(['websocket'])
      .setAuth({'token': driverJwt})   // add this
      .disableAutoConnect()
      .build(),
);
```

If the driver logs in again (new token), dispose the socket and connect again with the new token.

Nothing else changes: keep emitting `driver_online` (`{ driverId, pincode }`),
`update_driver_location` and `decline_order` exactly as now.

## New events the app can listen to

- `auth_error` `{ event, message }`: an event was refused (for example, a wrong or missing token).
  Log it. If `message` is `Login token required`, reconnect with the token or send the driver back to login.

## Rules on the server

- With a token, the driver ID always comes from the token. A different `driverId` in an event is refused.
- `update_driver_location` with an `orderId` is shared with the customer only if this driver is assigned to that order.
- Builds without a token keep working until the backend sets `SOCKET_AUTH_REQUIRED=true`. After that they can't go online.
  A connection without a token can never replace a driver who is already connected with a token.

## Backend env flags

| Flag | Default | Meaning |
|---|---|---|
| `SOCKET_AUTH_REQUIRED` | off | `true` = sockets must log in. Turn on once every app in use sends a token. |
| `SOCKET_TEST_TOOLS` | off | `true` = `/test`, `/test/trigger-order`, `join_testers` and `get_online_drivers` are open to everyone (local testing only). Admin logins can always use `join_testers` and `get_online_drivers`. |
