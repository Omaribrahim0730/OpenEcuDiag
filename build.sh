#!/usr/bin/env bash
set -euo pipefail
export PATH="/data/user/0/com.agy/files/usr/lib/jvm/java-21-openjdk/bin:/data/user/0/com.agy/files/usr/bin:$PATH"
export JAVA_HOME="/data/user/0/com.agy/files/usr/lib/jvm/java-21-openjdk"

PROJ="/data/user/0/com.agy/files/tets/OpenEcuDiag"
AJAR="/data/user/0/com.agy/files/usr/share/java/android.jar"
BUILD="$PROJ/build"
rm -rf "$BUILD"
mkdir -p "$BUILD/res_flat" "$BUILD/gen" "$BUILD/classes" "$BUILD/dex"

echo "1. Compiling resources with aapt2..."
aapt2 compile --dir "$PROJ/res" -o "$BUILD/res_flat/res.zip"

echo "2. Linking APK skeleton with aapt2..."
aapt2 link \
  -I /system/framework/framework-res.apk \
  --manifest "$PROJ/AndroidManifest.xml" \
  -A "$PROJ/assets" \
  --java "$BUILD/gen" \
  -o "$BUILD/unsigned.apk" \
  "$BUILD/res_flat/res.zip"

echo "3. Compiling Java sources..."
mapfile -t JAVA_FILES < <(find "$BUILD/gen" "$PROJ/src" -name "*.java")
javac -source 1.8 -target 1.8 -classpath "$AJAR" -d "$BUILD/classes" "${JAVA_FILES[@]}"

echo "4. Converting bytecode to DEX with d8..."
mapfile -t CLASS_FILES < <(find "$BUILD/classes" -name "*.class")
d8 --min-api 26 --lib "$AJAR" --output "$BUILD/dex" "${CLASS_FILES[@]}"

echo "5. Packaging classes.dex into 4-byte aligned APK..."
python3 - "$BUILD/unsigned.apk" "$BUILD/dex/classes.dex" "$BUILD/aligned.apk" <<'PY'
import sys, zipfile
src_apk, dex_path, out_apk = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(src_apk, 'r') as zin, zipfile.ZipFile(out_apk, 'w') as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == 'resources.arsc':
            zi = zipfile.ZipInfo(item.filename)
            zi.compress_type = zipfile.ZIP_STORED
            # Compute local header end offset and pad extra to 4-byte boundary (Android 11+ requirement)
            cur_off = zout.fp.tell()
            hdr_len = 30 + len(item.filename.encode('utf-8'))
            rem = (cur_off + hdr_len) % 4
            pad = (4 - rem) % 4
            zi.extra = b'\x00' * pad
            zout.writestr(zi, data)
        else:
            zi = zipfile.ZipInfo(item.filename)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zout.writestr(zi, data)
    zi = zipfile.ZipInfo('classes.dex')
    zi.compress_type = zipfile.ZIP_DEFLATED
    with open(dex_path, 'rb') as df:
        zout.writestr(zi, df.read())
PY

KEYSTORE="$PROJ/openecu_release.jks"
if [ ! -f "$KEYSTORE" ]; then
  echo "6. Generating signing keystore..."
  keytool -genkeypair -v -keystore "$KEYSTORE" -storetype PKCS12 \
    -alias openecu -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass openecu123 -keypass openecu123 \
    -dname "CN=OpenECU Diag, OU=CheryA21, O=Local, C=EG"
fi

echo "7. Signing APK with apksigner..."
apksigner sign \
  --ks "$KEYSTORE" \
  --ks-key-alias openecu \
  --ks-pass pass:openecu123 \
  --key-pass pass:openecu123 \
  --out "$BUILD/OpenEcuDiag.apk" \
  "$BUILD/aligned.apk"

apksigner verify --verbose "$BUILD/OpenEcuDiag.apk" | head -n 10
ls -lh "$BUILD/OpenEcuDiag.apk"
echo "BUILD_OK"
