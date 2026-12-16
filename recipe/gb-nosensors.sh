#!/system/bin/sh
# The Android 17 vendor image's sensors HAL is AOSP's example implementation: it invents an accelerometer, a proximity
# sensor, a hinge angle and more. Run GBOS with no sensors instead, as on the previous vendor image. Started from
# zzz-googlebook-waydroid.rc at post-fs-data, before the framework looks for the HAL.
#
# Order matters: Android waits forever for a HAL that is declared and not running, so the service is stopped only after
# its declaration has been covered. If anything before that fails, nothing changes. Does nothing on a vendor without it.
t=/apex/com.android.hardware.sensors/etc/vintf/sensors-default.xml
grep -q ISensors $t 2>/dev/null || exit 0
grep -q sensors-service.example /apex/com.android.hardware.sensors/etc/*.rc 2>/dev/null || exit 0
printf '<manifest version="9.0" type="device"/>\n' > /dev/gb-no-sensors.xml || exit 0
chmod 644 /dev/gb-no-sensors.xml
mount -o bind /dev/gb-no-sensors.xml $t || exit 0
grep -q ISensors $t && exit 0
touch /apex/apex-info-list.xml
setprop ctl.stop vendor.sensors-default
