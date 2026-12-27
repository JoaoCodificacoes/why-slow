import { gzipSync } from 'node:zlib';

// Zero-dependency encoder for google/pprof (perftools.profiles.Profile) protobuf wire format.

function encodeVarint(value) {
  let v = BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function fieldVarint(fieldNum, value) {
  const v = BigInt(value);
  if (v === 0n) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(v)]);
}

function fieldBytes(fieldNum, buf) {
  if (!buf.length) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function fieldString(fieldNum, str) {
  const buf = Buffer.from(str, 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodePackedVarints(fieldNum, values) {
  if (!values.length) return Buffer.alloc(0);
  const body = Buffer.concat(values.map((v) => encodeVarint(v)));
  return fieldBytes(fieldNum, body);
}

function encodeValueType(typeIdx, unitIdx) {
  return Buffer.concat([fieldVarint(1, typeIdx), fieldVarint(2, unitIdx)]);
}

function encodeLine(functionId, line) {
  return Buffer.concat([fieldVarint(1, functionId), fieldVarint(2, line)]);
}

function encodeLocation(id, functionId, line) {
  return Buffer.concat([fieldVarint(1, id), fieldBytes(4, encodeLine(functionId, line))]);
}

function encodeFunction(id, nameIdx, filenameIdx) {
  return Buffer.concat([
    fieldVarint(1, id),
    fieldVarint(2, nameIdx),
    fieldVarint(3, nameIdx),
    fieldVarint(4, filenameIdx),
  ]);
}

function encodeSample(locationIds, values) {
  return Buffer.concat([
    encodePackedVarints(1, locationIds),
    encodePackedVarints(2, values),
  ]);
}

/**
 * Convert a (preferably source-mapped) V8 CPUProfile into a gzipped pprof protobuf Buffer.
 * Compatible with `go tool pprof`, Grafana Pyroscope, and Parca.
 */
export function cpuProfileToPprof(
  profile,
  { timeNanos = BigInt(Date.now()) * 1_000_000n, samplingIntervalUs = 1000, gzip = true } = {},
) {
  const stringTable = [''];
  const stringIndex = new Map([['', 0]]);
  const intern = (str) => {
    const s = str ?? '';
    let idx = stringIndex.get(s);
    if (idx === undefined) {
      idx = stringTable.length;
      stringTable.push(s);
      stringIndex.set(s, idx);
    }
    return idx;
  };

  const frames = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
  const parents = new Map(
    profile.nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node.id])),
  );

  const functions = [];
  const functionMap = new Map();
  const locations = [];
  const locationMap = new Map();

  function getLocationId(callFrame) {
    const fnName = callFrame.functionName || '(anonymous)';
    const fileName = callFrame.url || '';
    const lineNum = Math.max(0, (callFrame.lineNumber ?? 0) + 1);
    const fnKey = `${fnName}\0${fileName}`;
    let fnId = functionMap.get(fnKey);
    if (!fnId) {
      fnId = functions.length + 1;
      functionMap.set(fnKey, fnId);
      functions.push(encodeFunction(fnId, intern(fnName), intern(fileName)));
    }
    const locKey = `${fnId}:${lineNum}`;
    let locId = locationMap.get(locKey);
    if (!locId) {
      locId = locations.length + 1;
      locationMap.set(locKey, locId);
      locations.push(encodeLocation(locId, fnId, lineNum));
    }
    return locId;
  }

  // Aggregate identical leaf-first call stacks.
  const aggregated = new Map();
  let totalUs = 0;
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];

  for (let i = 0; i < samples.length; i++) {
    const sampleUs = Math.max(0, deltas[i + 1] ?? samplingIntervalUs);
    const leafFirst = [];
    for (let id = samples[i]; id !== undefined; id = parents.get(id)) {
      const cf = frames.get(id);
      if (!cf) break;
      if (cf.functionName === '(idle)' || cf.functionName === '(root)') continue;
      leafFirst.push(getLocationId(cf));
    }
    if (!leafFirst.length) continue;
    totalUs += sampleUs;
    const key = leafFirst.join(',');
    const prev = aggregated.get(key);
    if (prev) {
      prev.count += 1;
      prev.us += sampleUs;
    } else {
      aggregated.set(key, { locationIds: leafFirst, count: 1, us: sampleUs });
    }
  }

  const samplesType = encodeValueType(intern('samples'), intern('count'));
  const cpuType = encodeValueType(intern('cpu'), intern('nanoseconds'));
  const periodType = encodeValueType(intern('cpu'), intern('nanoseconds'));

  const sampleMsgs = [...aggregated.values()].map(({ locationIds, count, us }) =>
    encodeSample(locationIds, [count, us * 1000]),
  );

  const durationNanos =
    profile.endTime && profile.startTime && profile.endTime > profile.startTime
      ? BigInt(Math.round(profile.endTime - profile.startTime)) * 1000n
      : BigInt(Math.round(totalUs)) * 1000n;

  const chunks = [
    fieldBytes(1, samplesType),
    fieldBytes(1, cpuType),
    ...sampleMsgs.map((b) => fieldBytes(2, b)),
    ...locations.map((b) => fieldBytes(4, b)),
    ...functions.map((b) => fieldBytes(5, b)),
    ...stringTable.map((s) => fieldString(6, s)),
    fieldVarint(9, timeNanos),
    fieldVarint(10, durationNanos),
    fieldBytes(11, periodType),
    fieldVarint(12, samplingIntervalUs * 1000),
  ];

  const raw = Buffer.concat(chunks);
  return gzip ? gzipSync(raw) : raw;
}
