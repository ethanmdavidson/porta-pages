// Stand-ins for the data mars-rover-ops.html streams, so it loads without the network: small Cloud-Optimized
// GeoTIFFs in the formats of the USGS archive, a Mars Trek tile, a short NASA traverse, and NASA's live feeds.
const zlib = require('node:zlib');

const CORS = { 'access-control-allow-origin': '*' };
const R_MARS = 3396190;
const DEG = Math.PI / 180;
const ROVER = { lon: 77.45088572, lat: 18.44462715 };  // where the app parks its sandbox rover

// Every image is SIZE x SIZE pixels of 1 m, in TILE x TILE tiles, centred on the rover.
const SIZE = 64;
const TILE = 32;
const FLOAT_NODATA = '-3.4028226550889045e+38';
const KINDS = [
  { match: /_ORTHO\.tif$/, bits: 16, format: 1, predictor: 2, nodata: '0', value: (x, y) => 300 + 9 * x + 4 * y },
  { match: /^DTEEC_.*\.tif$/, bits: 32, format: 3, predictor: 2, nodata: FLOAT_NODATA, value: (x, y) => -2570 + 0.05 * x - 0.02 * y },
  { match: /_orthoimage\.tif$/, bits: 32, format: 3, predictor: 3, nodata: FLOAT_NODATA, value: (x, y) => 0.2 + 0.004 * x + 0.002 * y },
  { match: /_dtm\.tif$/, bits: 32, format: 3, predictor: 3, nodata: FLOAT_NODATA, value: (x, y) => -2570 + 0.05 * x - 0.02 * y },
];

// A tile's samples, with the TIFF predictor applied: 2 differences whole samples along each row, 3 splits
// each row into byte planes (most significant first) and differences the bytes. Typed arrays use the
// machine's byte order, which is little-endian everywhere these tests run, as the TIFF header says.
function encodeTile(kind, tx, ty) {
  const a = kind.format === 3 ? new Float32Array(TILE * TILE) : new Uint16Array(TILE * TILE);
  for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) a[y * TILE + x] = kind.value(tx * TILE + x, ty * TILE + y);
  const bytes = new Uint8Array(a.buffer), bps = kind.bits / 8, rb = TILE * bps;
  for (let o = 0; o < bytes.length; o += rb) {
    if (kind.predictor === 2) {
      const s = kind.bits === 16 ? new Uint16Array(a.buffer, o, TILE) : new Uint32Array(a.buffer, o, TILE);
      for (let x = TILE - 1; x > 0; x--) s[x] -= s[x - 1];
    } else if (kind.predictor === 3) {
      const row = bytes.slice(o, o + rb);
      for (let i = 0; i < TILE; i++) for (let b = 0; b < bps; b++) bytes[o + (bps - b - 1) * TILE + i] = row[bps * i + b];
      for (let i = rb - 1; i > 0; i--) bytes[o + i] -= bytes[o + i - 1];
    }
  }
  return zlib.deflateSync(bytes);
}

// A little-endian classic TIFF with one IFD. tags are [tag, type, values]; the tile tables are added here.
function tiffFile(tags, tiles) {
  const BYTES = { 2: 1, 3: 2, 4: 4, 12: 8 };
  const all = [...tags, [324, 4, tiles.map(() => 0)], [325, 4, tiles.map((t) => t.length)]].sort((a, b) => a[0] - b[0]);
  let heap = 8 + 2 + all.length * 12 + 4;
  const at = all.map(([, type, values]) => {
    const len = BYTES[type] * values.length;
    if (len <= 4) return -1;
    const p = heap;
    heap += len + (len & 1);
    return p;
  });
  let end = heap;
  all.find((t) => t[0] === 324)[2] = tiles.map((t) => { const p = end; end += t.length; return p; });
  const buf = Buffer.alloc(end);
  buf.write('II', 0, 'latin1');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(all.length, 8);
  all.forEach(([tag, type, values], i) => {
    const e = 10 + i * 12;
    buf.writeUInt16LE(tag, e);
    buf.writeUInt16LE(type, e + 2);
    buf.writeUInt32LE(values.length, e + 4);
    let p = e + 8;
    if (at[i] >= 0) { buf.writeUInt32LE(at[i], p); p = at[i]; }
    for (const v of values) {
      if (type === 2) buf.writeUInt8(v, p);
      else if (type === 3) buf.writeUInt16LE(v, p);
      else if (type === 4) buf.writeUInt32LE(v, p);
      else buf.writeDoubleLE(v, p);
      p += BYTES[type];
    }
  });
  let p = heap;
  for (const t of tiles) { t.copy(buf, p); p += t.length; }
  return buf;
}

const cogs = new Map();
function cog(kind) {
  if (!cogs.has(kind)) {
    const tiles = [];
    for (let ty = 0; ty < SIZE / TILE; ty++) for (let tx = 0; tx < SIZE / TILE; tx++) tiles.push(encodeTile(kind, tx, ty));
    const left = R_MARS * ROVER.lon * DEG - SIZE / 2, top = R_MARS * ROVER.lat * DEG + SIZE / 2;
    cogs.set(kind, tiffFile([
      [256, 3, [SIZE]], [257, 3, [SIZE]], [258, 3, [kind.bits]], [259, 3, [8]], [277, 3, [1]],
      [317, 3, [kind.predictor]], [322, 3, [TILE]], [323, 3, [TILE]], [339, 3, [kind.format]],
      [33550, 12, [1, 1, 0]], [33922, 12, [0, 0, 0, left, top, 0]],
      [42113, 2, [...Buffer.from(kind.nodata + '\0', 'latin1')]],
    ], tiles));
  }
  return cogs.get(kind);
}

// Answers a Range request the way S3 does: 206 with the bytes asked for, clipped to the end of the file.
function ranged(buf, range) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(range || '');
  if (!m) return { body: buf, contentType: 'image/tiff', headers: CORS };
  const a = Number(m[1]), b = Math.min(m[2] ? Number(m[2]) : Infinity, buf.length - 1);
  if (a > b) return { status: 416, headers: { ...CORS, 'content-range': 'bytes */' + buf.length } };
  return { status: 206, body: buf.subarray(a, b + 1), contentType: 'image/tiff', headers: { ...CORS, 'content-range': `bytes ${a}-${b}/${buf.length}` } };
}

// A PNG of one colour. The app asks Mars Trek for JPEGs, but the browser goes by the bytes.
function solidPng(size, rgb) {
  const crc = (buf) => {
    let c = ~0;
    for (const x of buf) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);   // 8-bit RGB
  const row = Buffer.alloc(1 + 3 * size);
  for (let x = 0; x < size; x++) row.set(rgb, 1 + 3 * x);
  const pixels = zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}
const TILE_PNG = solidPng(256, [150, 90, 60]);   // Trek tiles are 256 px, and the app draws them as such

const point = (sol, rmc, lon, lat, elev, dist) => ({
  type: 'Feature',
  properties: { sol, RMC: rmc, lon, lat, elev_geoid: elev, yaw: 90, dist_total_m: dist },
  geometry: { type: 'Point', coordinates: [lon, lat] },
});
const MMGIS = {
  'M20_waypoints.json': {
    type: 'FeatureCollection',
    features: [point(13, '3_0', ROVER.lon, ROVER.lat, -2569.91, 0), point(15, '3_1', 77.4502, 18.4451, -2569.4, 31.6)],
  },
  'M20_traverse.json': {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { sol: 15 }, geometry: { type: 'LineString', coordinates: [[ROVER.lon, ROVER.lat], [77.4502, 18.4451]] } }],
  },
};

// NASA's live feeds: a Navcam frame sent as the whole frame cut down 4x and one tile at full resolution, a
// weather report, and DSN Now with an antenna on MRO. The image files come without CORS headers, as NASA's do.
const RAW = 'https://mars.nasa.gov/mars2020-raw-images/pub/ods/surface/sol/00013/ids/edr/browse/ncam/';
function rawImage(part, rect, scale) {
  const id = 'NLF_0013_0667974500_123ECM_N0030000NCAM00500_' + part, file = RAW + id + '01';
  return {
    imageid: id, sol: 13, site: 3, drive: '0', camera: { instrument: 'NAVCAM_LEFT' }, sample_type: 'Full', credit: 'NASA/JPL-Caltech',
    date_taken_utc: '2021-03-04T20:00:00.000', date_taken_mars: 'Sol-00013M14:00:00.000', date_received: '2021-03-04T23:00:00Z',
    extended: { sclk: '667974500.123', mastAz: '90', mastEl: '-30', scaleFactor: String(scale), subframeRect: rect },
    image_files: { small: file + '_320.jpg', medium: file + '_800.jpg', large: file + '_1200.jpg', full_res: file + '.png' },
    link: 'https://mars.nasa.gov/mars2020/multimedia/raw-images/' + id,
  };
}
const RSS = {
  raw_images: { images: [rawImage('01_295J', '(1,1,5120,3840)', 4), rawImage('02_090J', '(2417,1609,1296,976)', 1)], per_page: 100, total_results: 2, page: 0 },
  weather: { sols: [{ terrestrial_date: '2024-04-27', sol: '1133', ls: '244.106', season: 'late autumn', min_temp: -79.3, max_temp: -24.7, pressure: 778.9 }] },
};
const DSN_XML = '<dsn><station name="gdscc" friendlyName="Goldstone" timeUTC="1797087460000" timeZoneOffset="-28800000.0"/>'
  + '<dish name="DSS23" azimuthAngle="237" elevationAngle="54" windSpeed="11" isMSPA="false" isArray="false" isDDOR="false" activity="Spacecraft Telemetry, Tracking, and Command">'
  + '<downSignal active="true" signalType="data" dataRate="3000000" frequency="0" band="X" power="-120" spacecraft="MRO" spacecraftID="-74"/>'
  + '<target name="MRO" id="74" uplegRange="161000000" downlegRange="161000000" rtlt="1070"/></dish><timestamp>1797087460000</timestamp></dsn>';

// The response to fulfill a request with, or null if it isn't one of the app's.
function marsFixture(request) {
  const url = new URL(request.url()), name = url.pathname.split('/').pop();
  const known = ['astrogeo-ard.s3.us-west-2.amazonaws.com', 'trek.nasa.gov', 'mars.nasa.gov', 'eyes.nasa.gov'].includes(url.host);
  if (!known) return null;
  if (request.method() === 'OPTIONS') {
    const asked = request.headers()['access-control-request-headers'];
    return { status: 204, headers: { ...CORS, 'access-control-allow-methods': 'GET', ...(asked ? { 'access-control-allow-headers': asked } : {}) } };
  }
  if (url.host === 'astrogeo-ard.s3.us-west-2.amazonaws.com') {
    const kind = KINDS.find((k) => k.match.test(name));
    return kind ? ranged(cog(kind), request.headers().range) : null;
  }
  if (url.host === 'trek.nasa.gov') return name.endsWith('.jpg') ? { body: TILE_PNG, contentType: 'image/png', headers: CORS } : null;
  if (url.host === 'eyes.nasa.gov') return url.pathname === '/dsn/data/dsn.xml' ? { body: DSN_XML, contentType: 'text/xml', headers: CORS } : null;
  if (url.pathname === '/rss/api/') {
    const feed = url.searchParams.get('feed');
    return Object.hasOwn(RSS, feed) ? { json: RSS[feed], headers: CORS } : null;
  }
  if (url.pathname.startsWith('/mars2020-raw-images/')) return name.endsWith('.jpg') ? { body: TILE_PNG, contentType: 'image/png' } : null;
  return MMGIS[name] ? { json: MMGIS[name], headers: CORS } : null;
}

module.exports = { marsFixture };
