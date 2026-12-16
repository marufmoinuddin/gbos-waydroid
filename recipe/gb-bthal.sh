#!/system/bin/sh
# Bluetooth HCI HAL launcher (replaces the stock service definition of vendor.bluetooth-1-1 from zzz-googlebook-waydroid.rc).
# If the host helper (gb-bt-bridge, systemd unit on the host) is reachable on the Waydroid bridge address, run the Java HAL that
# forwards HCI to the host's real adapter; otherwise fall back to the stock simulated controller (RootCanal) so Bluetooth keeps
# working as before. The decision is made each time the service (re)starts, i.e. at boot; restart Waydroid after installing the host
# helper. A bare port probe never touches the host adapter (the helper only takes it after a hello frame).
HOST=192.168.240.1
PORT=6611
# init starts this service in the first seconds of the boot, but eth0 only gets its address once system_server is up. On a slow
# boot (the first one after an upgrade, or system_server restarting) that takes minutes, and until then the helper cannot be
# reached however long we probe: wait for the address first, and only then start the 20 s the helper gets to answer.
w=0
while [ $w -lt 600 ] && ! ip -4 addr show dev eth0 2>/dev/null | grep -q "inet "; do
    sleep 1; w=$((w + 1))
done
for i in $(seq 1 100); do                      # up to ~20 s (0.2s poll), so bthal starts as soon as the helper answers
    if toybox nc -w 1 $HOST $PORT </dev/null >/dev/null 2>&1; then
        CLASSPATH=/system/etc/bthal.apk:/system/framework/android.hidl.base-V1.0-java.jar:/system/framework/android.hidl.manager-V1.0-java.jar \
            exec app_process /system/bin com.gbos.bthal.Main $HOST $PORT
    fi
    sleep 0.2
done
exec /vendor/bin/hw/android.hardware.bluetooth@1.1-service.sim
