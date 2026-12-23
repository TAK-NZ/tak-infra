/**
 * Reads the few AndroidManifest.xml values an ATAK Update Server index needs from an APK.
 *
 * An APK stores its manifest as binary XML (AXML). This parser covers what the manifest of a plugin uses: the string
 * pool and start-element attributes. It does not resolve resource references, so values stored as references (the
 * app label, for instance) are not available; callers supply the display name.
 */
import { createHash } from 'crypto';
import { readZipEntry } from './zip';

const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const UTF8_FLAG = 1 << 8;

const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;

export interface ApkInfo {
  packageName: string;
  versionCode: number;
  versionName: string;
  /** Minimum Android API level (uses-sdk minSdkVersion). */
  minSdkVersion: number;
  /** Value of the plugin-api meta-data, e.g. "com.atakmap.app@5.7.0.CIV". Undefined for a non-plugin APK. */
  pluginApi?: string;
  sha256: string;
  size: number;
}

interface Attribute {
  name: string;
  value: string | number | undefined;
}

function readLength8(data: Buffer, pos: number): [number, number] {
  let length = data[pos];
  if (length & 0x80) {
    length = ((length & 0x7f) << 8) | data[pos + 1];
    return [length, 2];
  }
  return [length, 1];
}

function readLength16(data: Buffer, pos: number): [number, number] {
  let length = data.readUInt16LE(pos);
  if (length & 0x8000) {
    length = ((length & 0x7fff) << 16) | data.readUInt16LE(pos + 2);
    return [length, 4];
  }
  return [length, 2];
}

function parseStringPool(data: Buffer, chunkStart: number): string[] {
  const headerSize = data.readUInt16LE(chunkStart + 2);
  const stringCount = data.readUInt32LE(chunkStart + 8);
  const flags = data.readUInt32LE(chunkStart + 16);
  const stringsStart = data.readUInt32LE(chunkStart + 20);
  const utf8 = (flags & UTF8_FLAG) !== 0;
  const strings: string[] = [];
  for (let i = 0; i < stringCount; i++) {
    const offset = data.readUInt32LE(chunkStart + headerSize + i * 4);
    let pos = chunkStart + stringsStart + offset;
    if (utf8) {
      const [, charBytes] = readLength8(data, pos);
      pos += charBytes;
      const [byteLength, lengthBytes] = readLength8(data, pos);
      pos += lengthBytes;
      strings.push(data.toString('utf8', pos, pos + byteLength));
    } else {
      const [charLength, lengthBytes] = readLength16(data, pos);
      pos += lengthBytes;
      strings.push(data.toString('utf16le', pos, pos + charLength * 2));
    }
  }
  return strings;
}

/** Walks the binary XML and calls onElement for every start tag. */
function walkAxml(data: Buffer, onElement: (tag: string, attributes: Attribute[]) => void): void {
  if (data.length < 8 || data.readUInt16LE(0) !== 0x0003) {
    throw new Error('AndroidManifest.xml is not binary XML');
  }
  let strings: string[] = [];
  let pos = data.readUInt16LE(2);
  while (pos + 8 <= data.length) {
    const type = data.readUInt16LE(pos);
    const size = data.readUInt32LE(pos + 4);
    if (size < 8) {
      throw new Error('Corrupt binary XML chunk');
    }
    if (type === RES_STRING_POOL_TYPE) {
      strings = parseStringPool(data, pos);
    } else if (type === RES_XML_START_ELEMENT_TYPE) {
      const ext = pos + 16;
      const tag = strings[data.readInt32LE(ext + 4)];
      const attributeStart = data.readUInt16LE(ext + 8);
      const attributeSize = data.readUInt16LE(ext + 10);
      const attributeCount = data.readUInt16LE(ext + 12);
      const attributes: Attribute[] = [];
      for (let i = 0; i < attributeCount; i++) {
        const attr = ext + attributeStart + i * attributeSize;
        const name = strings[data.readInt32LE(attr + 4)];
        const rawValue = data.readInt32LE(attr + 8);
        const dataType = data[attr + 15];
        const dataValue = data.readUInt32LE(attr + 16);
        let value: string | number | undefined;
        if (rawValue >= 0) {
          value = strings[rawValue];
        } else if (dataType === TYPE_STRING) {
          value = strings[dataValue];
        } else if (dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX) {
          value = dataValue | 0;
        }
        attributes.push({ name, value });
      }
      onElement(tag, attributes);
    }
    pos += size;
  }
}

function attr(attributes: Attribute[], name: string): string | number | undefined {
  return attributes.find((a) => a.name === name)?.value;
}

export function readApk(apk: Buffer): ApkInfo {
  const manifest = readZipEntry(apk, 'AndroidManifest.xml');
  if (!manifest) {
    throw new Error('APK has no AndroidManifest.xml');
  }

  let packageName: string | undefined;
  let versionCode: number | undefined;
  let versionName: string | undefined;
  let minSdkVersion = 1;
  let pluginApi: string | undefined;

  walkAxml(manifest, (tag, attributes) => {
    if (tag === 'manifest') {
      packageName = String(attr(attributes, 'package') ?? '');
      versionCode = Number(attr(attributes, 'versionCode'));
      versionName = String(attr(attributes, 'versionName') ?? '');
    } else if (tag === 'uses-sdk') {
      const min = attr(attributes, 'minSdkVersion');
      if (typeof min === 'number') {
        minSdkVersion = min;
      }
    } else if (tag === 'meta-data' && attr(attributes, 'name') === 'plugin-api') {
      pluginApi = String(attr(attributes, 'value') ?? '');
    }
  });

  if (!packageName || versionCode === undefined || !Number.isInteger(versionCode) || !versionName) {
    throw new Error('AndroidManifest.xml lacks package, versionCode or versionName');
  }

  return {
    packageName,
    versionCode,
    versionName,
    minSdkVersion,
    pluginApi: pluginApi || undefined,
    sha256: createHash('sha256').update(apk).digest('hex'),
    size: apk.length,
  };
}

/**
 * The version folder ATAK asks for: the major.minor.submajor version of its own plugin API, which is
 * ATAKConstants.getAbiVersion(). ATAK takes the plugin API ("com.atakmap.app@5.9.0.CIV"), strips the package prefix and
 * drops the last component, the flavor ("CIV"), which gives "5.9.0". It then requests <base>/5.9.0/product.infz. A
 * plain "5.9.0" (a version from the tak.gov catalog) is already the folder name.
 */
export function abiFolderFor(pluginApi: string): string {
  const stripped = pluginApi.replace(/^.*@/, '').replace(/\.[A-Za-z]+$/, '');
  const parts = stripped.split('.');
  if (parts.length !== 3 || !parts.every((p) => /^\d+$/.test(p))) {
    throw new Error(`Cannot derive an ATAK version folder from plugin API "${pluginApi}"`);
  }
  return stripped;
}

/** Orders ATAK version folders (three numbers each) by number, oldest first: 5.9.0 comes before 5.10.0. A text sort puts 5.10.0 first. */
export function compareAbiFolders(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}
