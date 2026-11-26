# Legrand with HomeKit Code

Homey Pro app for local control of Legrand and BTicino devices.

The app connects to a Legrand gateway or a BTicino Smarther thermostat on the local network over the HomeKit Accessory Protocol (HAP), using the device's 8-digit HomeKit code.

## Supported devices

- Lights and dimmers (on/off, dim, hue/saturation, color temperature)
- Smart outlets (on/off)
- Roller shutters (position 0-100%, movement state)
- BTicino Smarther thermostats (target temperature, current temperature, humidity, mode)
- Scene switches that report HomeKit button events

## Why not Zigbee directly?

Legrand / Netatmo devices cannot be paired reliably to Homey's own Zigbee radio. During joining they expect answers that normally come from the Legrand gateway, which apps on Homey cannot provide, and older firmware only works on Zigbee channel 11. Pairing a device to Homey would also remove it from the Legrand gateway. The app therefore talks to the gateway over HomeKit instead.

## Diagnostics

The app keeps the most recent HomeKit events, subscriptions and connection changes in memory:

```
homey api raw --path /api/app/com.legrand.homekit.local/diagnostics --json
```
