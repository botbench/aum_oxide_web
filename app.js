'use strict';

// ─── Binary plist parser ───────────────────────────────────────────────────────

function readUIntBE(u8, off, size) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + u8[off + i];
  return v;
}

function parseBinaryPlist(buf) {
  const u8 = new Uint8Array(buf);
  const len = u8.length;

  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3], u8[4], u8[5]);
  if (magic !== 'bplist') throw new Error('Not a binary plist');

  // Trailer occupies the last 32 bytes
  const t = len - 32;
  const offsetIntSize = u8[t + 6];
  const objRefSize    = u8[t + 7];
  const numObjects    = readUIntBE(u8, t + 8,  8);
  const topObject     = readUIntBE(u8, t + 16, 8);
  const tableOffset   = readUIntBE(u8, t + 24, 8);

  const offsets = new Array(numObjects);
  for (let i = 0; i < numObjects; i++) {
    offsets[i] = readUIntBE(u8, tableOffset + i * offsetIntSize, offsetIntSize);
  }

  function countAt(off, info) {
    if (info !== 0xF) return [info, off + 1];
    // Next byte is a 0x1n int marker; n gives 2^n byte count
    const intSize = 1 << (u8[off + 1] & 0xF);
    return [readUIntBE(u8, off + 2, intSize), off + 2 + intSize];
  }

  function parse(idx) {
    const off    = offsets[idx];
    const marker = u8[off];
    const type   = (marker >> 4) & 0xF;
    const info   = marker & 0xF;

    switch (type) {
      case 0x0:
        if (info === 0x8) return false;
        if (info === 0x9) return true;
        return null;
      case 0x1: {
        const nb = 1 << info;
        return readUIntBE(u8, off + 1, nb);
      }
      case 0x2: {
        const view = new DataView(buf);
        return info === 2 ? view.getFloat32(off + 1, false) : view.getFloat64(off + 1, false);
      }
      case 0x4: {
        const [n, d] = countAt(off, info);
        return u8.subarray(d, d + n);
      }
      case 0x5: {
        const [n, d] = countAt(off, info);
        let s = '';
        for (let i = d; i < d + n; i++) s += String.fromCharCode(u8[i]);
        return s;
      }
      case 0x6: {
        const [n, d] = countAt(off, info);
        return new TextDecoder('utf-16be').decode(u8.subarray(d, d + n * 2));
      }
      case 0x8: {
        // UID — wrap as CF$UID dict for uniform handling with XML plists
        return { 'CF$UID': readUIntBE(u8, off + 1, info + 1) };
      }
      case 0xA: {
        const [n, d] = countAt(off, info);
        const refs = [];
        for (let i = 0; i < n; i++) refs.push(readUIntBE(u8, d + i * objRefSize, objRefSize));
        return refs.map(r => parse(r));
      }
      case 0xC: {
        // Set — treat like array
        const [n, d] = countAt(off, info);
        const refs = [];
        for (let i = 0; i < n; i++) refs.push(readUIntBE(u8, d + i * objRefSize, objRefSize));
        return refs.map(r => parse(r));
      }
      case 0xD: {
        const [n, d] = countAt(off, info);
        const ks = [], vs = [];
        for (let i = 0; i < n; i++) {
          ks.push(readUIntBE(u8, d +       i  * objRefSize, objRefSize));
          vs.push(readUIntBE(u8, d + (n + i) * objRefSize, objRefSize));
        }
        const obj = {};
        for (let i = 0; i < n; i++) obj[parse(ks[i])] = parse(vs[i]);
        return obj;
      }
      default:
        return null;
    }
  }

  return parse(topObject);
}

// ─── XML plist parser ──────────────────────────────────────────────────────────

function parseXmlNode(el) {
  switch (el.tagName) {
    case 'dict': {
      const ch = [...el.children];
      const obj = {};
      for (let i = 0; i < ch.length; i += 2) {
        obj[ch[i].textContent] = parseXmlNode(ch[i + 1]);
      }
      return obj;
    }
    case 'array':
      return [...el.children].map(parseXmlNode);
    case 'string':
      return el.textContent;
    case 'integer':
      return parseInt(el.textContent, 10);
    case 'real':
      return parseFloat(el.textContent);
    case 'true':
      return true;
    case 'false':
      return false;
    case 'data': {
      const b64 = el.textContent.replace(/\s/g, '');
      const raw = atob(b64);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      return arr;
    }
    default:
      return null;
  }
}

function parseXmlPlist(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const err = doc.querySelector('parsererror');
  if (err) throw new Error('XML parse error: ' + err.textContent.substring(0, 120));
  const plist = doc.querySelector('plist');
  if (!plist) throw new Error('No <plist> element found');
  return parseXmlNode(plist.firstElementChild);
}

// ─── NSKeyedArchiver decoder ───────────────────────────────────────────────────

function decodeNSKeyedArchiver(plist) {
  if (!plist || typeof plist !== 'object') throw new Error('Invalid plist structure');
  const objects = plist['$objects'];
  if (!Array.isArray(objects)) throw new Error('Missing $objects array — not an NSKeyedArchiver plist');

  const top = plist['$top'];
  if (!top || !top['root']) throw new Error('Missing $top.root');

  const cache = new Map();
  const visiting = new Set();

  function resolveUid(uid) {
    if (uid === 0) return null;
    if (cache.has(uid)) return cache.get(uid);
    if (visiting.has(uid)) return null; // cycle guard
    visiting.add(uid);
    const decoded = decodeVal(objects[uid]);
    visiting.delete(uid);
    cache.set(uid, decoded);
    return decoded;
  }

  function decodeVal(val) {
    if (val === null || val === undefined) return null;
    if (val === '$null') return null;
    if (typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(decodeVal);

    if ('CF$UID' in val) return resolveUid(val['CF$UID']);

    // NSDictionary / NSMutableDictionary
    if ('NS.keys' in val) {
      const keys = decodeVal(val['NS.keys']);
      const vals = decodeVal(val['NS.objects']);
      const dict = {};
      const ks = Array.isArray(keys) ? keys : [];
      const vs = Array.isArray(vals) ? vals : [];
      for (let i = 0; i < ks.length; i++) {
        if (ks[i] != null) dict[ks[i]] = vs[i] !== undefined ? vs[i] : null;
      }
      return dict;
    }

    // Plain keyed object — decode all values, strip $class
    const result = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === '$class') continue;
      result[k] = decodeVal(v);
    }
    return result;
  }

  return decodeVal(top['root']);
}

// ─── AUM → OXI conversion ─────────────────────────────────────────────────────

// "reserved" = MIDI spec-defined (hard avoid); "soft" = conventionally claimed.
// CCs absent from this map are free for custom assignment.
const CC_ANNOTATIONS = {
  0:   ['reserved', 'Bank Select MSB'],
  1:   ['reserved', 'Modulation Wheel'],
  6:   ['reserved', 'Data Entry MSB'],
  7:   ['reserved', 'Channel Volume'],
  10:  ['reserved', 'Pan'],
  11:  ['reserved', 'Expression Controller'],
  32:  ['reserved', 'Bank Select LSB'],
  38:  ['reserved', 'Data Entry LSB'],
  64:  ['reserved', 'Sustain Pedal'],
  65:  ['reserved', 'Portamento On/Off'],
  66:  ['reserved', 'Sostenuto'],
  67:  ['reserved', 'Soft Pedal'],
  68:  ['reserved', 'Legato Footswitch'],
  69:  ['reserved', 'Hold 2'],
  96:  ['reserved', 'Data Increment'],
  97:  ['reserved', 'Data Decrement'],
  98:  ['reserved', 'NRPN LSB'],
  99:  ['reserved', 'NRPN MSB'],
  100: ['reserved', 'RPN LSB'],
  101: ['reserved', 'RPN MSB'],
  120: ['reserved', 'All Sound Off'],
  121: ['reserved', 'Reset All Controllers'],
  122: ['reserved', 'Local Control On/Off'],
  123: ['reserved', 'All Notes Off'],
  124: ['reserved', 'Omni Mode Off'],
  125: ['reserved', 'Omni Mode On'],
  126: ['reserved', 'Mono Mode On'],
  127: ['reserved', 'Poly Mode On'],
  // Soft — conventionally claimed, not spec-locked
  70:  ['soft', 'Sound Controller 1 (Sound Variation)'],
  71:  ['soft', 'Sound Controller 2 (Timbre)'],
  72:  ['soft', 'Sound Controller 3 (Release Time)'],
  73:  ['soft', 'Sound Controller 4 (Attack Time)'],
  74:  ['soft', 'Sound Controller 5 (Brightness)'],
  75:  ['soft', 'Sound Controller 6 (Decay Time)'],
  76:  ['soft', 'Sound Controller 7 (Vibrato Rate)'],
  77:  ['soft', 'Sound Controller 8 (Vibrato Depth)'],
  78:  ['soft', 'Sound Controller 9 (Vibrato Delay)'],
  79:  ['soft', 'Sound Controller 10'],
  84:  ['soft', 'Portamento Control'],
  91:  ['soft', 'Reverb Send Level'],
  92:  ['soft', 'Tremolo Depth'],
  93:  ['soft', 'Chorus Send Level'],
  94:  ['soft', 'Celeste Depth'],
  95:  ['soft', 'Phaser Depth'],
};

function classifyCc(cc) {
  return CC_ANNOTATIONS[cc] || null;
}

const SKIP_PREFIXES = ['_AUMNode:', '_collection_'];
const SEQ_STEP_RE   = /seqStep\d+/;

function shouldSkip(name) {
  return SKIP_PREFIXES.some(p => name.startsWith(p)) || SEQ_STEP_RE.test(name);
}

function detectPrefix(names) {
  if (!names.length) return '';

  const lowerLeads = names.map(n => {
    let i = 0;
    while (i < n.length && n[i] >= 'a' && n[i] <= 'z') i++;
    return n.substring(0, i);
  });

  if (!lowerLeads[0]) return '';
  let common = lowerLeads[0];
  for (let i = 1; i < lowerLeads.length; i++) {
    const p = lowerLeads[i];
    if (!p) return '';
    let j = 0;
    while (j < common.length && j < p.length && common[j] === p[j]) j++;
    common = common.substring(0, j);
    if (!common) return '';
  }
  return common;
}

function prettifyName(raw, prefix) {
  let name = raw;

  if (prefix && name.startsWith(prefix)) name = name.substring(prefix.length);
  if (!name) return raw;

  // Capitalize first letter if lowercase
  if (name[0] >= 'a' && name[0] <= 'z') name = name[0].toUpperCase() + name.slice(1);

  // Insert spaces at camelCase and letter/digit boundaries
  name = name.replace(/([a-z])([A-Z])/g, '$1 $2');
  name = name.replace(/([a-zA-Z])([0-9])/g, '$1 $2');
  name = name.replace(/([0-9])([A-Z])/g, '$1 $2');

  // Title-case each word
  name = name.trim().split(' ')
    .filter(w => w)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');

  // Restore known all-caps abbreviations
  for (const abbr of ['Adsr', 'Lfo', 'Pwm', 'Osc']) {
    name = name.replaceAll(abbr, abbr.toUpperCase());
  }

  return name || raw;
}

function makeParamAbbr(displayName, used) {
  const words = displayName.split(' ').filter(w => w);
  let candidate;

  if (!words.length) {
    candidate = '????';
  } else if (words.length === 1) {
    const w = words[0];
    candidate = (w + w[w.length - 1].repeat(3)).substring(0, 4);
  } else {
    const parts = words.map(w => /^\d+$/.test(w) ? w : w.substring(0, 2));
    candidate = parts.join('').substring(0, 4).padEnd(4, 'x');
  }

  const base = candidate;
  let suffix = 1;
  while (used.has(candidate)) {
    candidate = base.substring(0, 3) + suffix++;
  }
  used.add(candidate);
  return candidate;
}

function makeInstrumentAbbr(name) {
  const words = name.trim().split(/\s+/);
  return words
    .map(w => (/\d/.test(w) || w.length > 2) ? w.charAt(0).toUpperCase() : w.charAt(0).toLowerCase())
    .join('')
    .substring(0, 4) || '????';
}

function toInstrumentId(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function convertAumToOxi(decoded, enableAll = false) {
  // Extract instrument name from metadata
  let instrumentName = 'Unknown Synth';
  if (typeof decoded['_collection_map_name'] === 'string' && decoded['_collection_map_name']) {
    const raw = decoded['_collection_map_name'];
    const cut = raw.indexOf('.AU-');
    instrumentName = (cut > 0 ? raw.substring(0, cut) : raw).trim() || instrumentName;
  }

  // Collect valid parameter entries
  const paramMap = {};
  for (const [key, val] of Object.entries(decoded)) {
    if (shouldSkip(key)) continue;
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    paramMap[key] = val;
  }

  const paramNames = Object.keys(paramMap).sort();
  const prefix     = detectPrefix(paramNames);

  // Build OXI parameters
  const usedAbbrs  = new Set();
  const ccWarnings = [];
  let mappedCount  = 0;

  const parameters = paramNames.map(rawName => {
    const mapping  = paramMap[rawName];
    const spec     = (mapping.specState && typeof mapping.specState === 'object') ? mapping.specState : {};
    const enabled  = enableAll || spec.enabled === true;
    const cc       = enabled ? (typeof spec.data1 === 'number' ? spec.data1 : 0) : 0;
    const aum_ch   = typeof mapping.channel === 'number' ? mapping.channel : 255;
    const minMidi  = Math.round((typeof mapping.min === 'number' ? mapping.min : 0.0) * 127);
    const maxMidi  = Math.round((typeof mapping.max === 'number' ? mapping.max : 1.0) * 127);
    const name     = prettifyName(rawName, prefix);

    if (enabled) mappedCount++;

    if (cc > 0) {
      const ann = classifyCc(cc);
      if (ann) ccWarnings.push({ cc, level: ann[0], desc: ann[1], param: name });
    }

    return {
      type:          'cc',
      name,
      abbr:          makeParamAbbr(name, usedAbbrs),
      minimum:       minMidi,
      maximum:       maxMidi,
      default_value: 0,
      nr1:           cc,
      nr2:           0,
      value_labels:  [],
    };
  });

  const id   = toInstrumentId(instrumentName);
  const abbr = makeInstrumentAbbr(instrumentName);

  const doc = {
    id,
    name:         instrumentName,
    abbr,
    manufacturer: 'ACME CORP',
    parameters,
    script:       null,
  };

  return { doc, mappedCount, prefix, paramCount: parameters.length, ccWarnings };
}

// ─── Plist deep-clone & XML serialiser ────────────────────────────────────────

function deepClonePlist(val) {
  if (val === null || val === undefined) return val;
  if (typeof val !== 'object') return val;
  if (val instanceof Uint8Array) return new Uint8Array(val);
  if (Array.isArray(val)) return val.map(deepClonePlist);
  const out = {};
  for (const [k, v] of Object.entries(val)) out[k] = deepClonePlist(v);
  return out;
}

function serializePlistXml(val) {
  function x(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function b64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }
  function ser(v) {
    if (v === null || v === undefined) return '<string>$null</string>';
    if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
    if (typeof v === 'number') {
      return (Number.isInteger(v) && !Object.is(v, -0))
        ? `<integer>${v}</integer>`
        : `<real>${v}</real>`;
    }
    if (typeof v === 'string') return `<string>${x(v)}</string>`;
    if (v instanceof Uint8Array) return `<data>${b64(v)}</data>`;
    if (Array.isArray(v)) return `<array>${v.map(ser).join('')}</array>`;
    if (typeof v === 'object') {
      const body = Object.entries(v).map(([k, w]) => `<key>${x(k)}</key>${ser(w)}`).join('');
      return `<dict>${body}</dict>`;
    }
    return '';
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${ser(val)}
</plist>`;
}

// ─── Sequential CC assignment ──────────────────────────────────────────────────

function assignSequentialCCs(rawPlist) {
  const modified = deepClonePlist(rawPlist);
  const objects  = modified['$objects'];

  // Resolve a potential UID ref to its actual value
  function res(v) {
    if (v && typeof v === 'object' && 'CF$UID' in v) return objects[v['CF$UID']];
    return v;
  }

  // Append a value to $objects and return a UID ref to it
  function addObj(val) {
    const idx = objects.length;
    objects.push(val);
    return { 'CF$UID': idx };
  }

  // Find first occurrence of val in $objects (for reuse), or add it
  function findOrAddObj(val) {
    for (let i = 0; i < objects.length; i++) {
      if (objects[i] === val) return { 'CF$UID': i };
    }
    return addObj(val);
  }

  // Get a named field from either NSDictionary (NS.keys/NS.objects) or keyed object
  function getField(obj, name) {
    if ('NS.keys' in obj) {
      const idx = obj['NS.keys'].findIndex(k => res(k) === name);
      return idx >= 0 ? obj['NS.objects'][idx] : undefined;
    }
    return obj[name];
  }

  // Set a named field, updating the UID ref in place (or appending key if absent)
  function setField(obj, name, uidRef) {
    if ('NS.keys' in obj) {
      const idx = obj['NS.keys'].findIndex(k => res(k) === name);
      if (idx >= 0) {
        obj['NS.objects'][idx] = uidRef;
      } else {
        obj['NS.keys'].push(addObj(name));
        obj['NS.objects'].push(uidRef);
      }
    } else {
      obj[name] = uidRef;
    }
  }

  // Navigate to root NSDictionary
  const rootRef  = modified['$top']['root'];
  const rootUid  = rootRef && 'CF$UID' in rootRef ? rootRef['CF$UID'] : rootRef;
  const rootDict = objects[rootUid];
  if (!rootDict || !('NS.keys' in rootDict)) return { modified, ccCount: 0 };

  // Gather non-skipped parameter entries and sort alphabetically (mirrors OXI order)
  const paramEntries = [];
  const nsKeys = rootDict['NS.keys'];
  const nsObjs = rootDict['NS.objects'];

  for (let i = 0; i < nsKeys.length; i++) {
    const keyStr  = res(nsKeys[i]);
    if (typeof keyStr !== 'string' || shouldSkip(keyStr)) continue;
    const paramObj = res(nsObjs[i]);
    if (!paramObj || typeof paramObj !== 'object' || Array.isArray(paramObj)) continue;
    paramEntries.push({ keyStr, paramObj });
  }
  paramEntries.sort((a, b) => a.keyStr < b.keyStr ? -1 : a.keyStr > b.keyStr ? 1 : 0);

  // First pass: collect CC numbers already in use (assigned regardless of enabled state)
  const usedCCs = new Set();
  for (const { paramObj } of paramEntries) {
    const specRef = getField(paramObj, 'specState');
    if (specRef === undefined) continue;
    const specObj = res(specRef);
    if (!specObj || typeof specObj !== 'object' || Array.isArray(specObj)) continue;
    const data1 = res(getField(specObj, 'data1'));
    if (typeof data1 === 'number' && data1 > 0) usedCCs.add(data1);
  }

  // Second pass: assign sequential CCs to unassigned params, skipping used CCs
  let nextCC = 1;
  function getNextCC() {
    while (usedCCs.has(nextCC)) nextCC++;
    usedCCs.add(nextCC);
    return nextCC++;
  }

  for (const { paramObj } of paramEntries) {
    const specRef = getField(paramObj, 'specState');
    if (specRef === undefined) continue;
    const specObj = res(specRef);
    if (!specObj || typeof specObj !== 'object' || Array.isArray(specObj)) continue;
    const data1 = res(getField(specObj, 'data1'));
    if (typeof data1 === 'number' && data1 > 0) continue;

    setField(specObj, 'data1', addObj(getNextCC()));
  }

  return { modified, ccCount: usedCCs.size };
}

// ─── File I/O ──────────────────────────────────────────────────────────────────

async function processFile(file) {
  const autoCC    = document.getElementById('auto-cc').checked;
  const enableAll = document.getElementById('enable-all').checked;
  showLoading();
  try {
    const buffer = await file.arrayBuffer();
    const u8     = new Uint8Array(buffer);

    // Detect binary vs XML plist
    let plist;
    const head = String.fromCharCode(u8[0], u8[1], u8[2], u8[3], u8[4], u8[5]);
    if (head === 'bplist') {
      plist = parseBinaryPlist(buffer);
    } else {
      const text = new TextDecoder().decode(buffer);
      if (!text.includes('<plist')) {
        throw new Error('File does not appear to be a plist. Expected an .aum_midimap file.');
      }
      plist = parseXmlPlist(text);
    }

    if (!plist || plist['$archiver'] !== 'NSKeyedArchiver') {
      throw new Error('Not an NSKeyedArchiver plist. Is this an AUM MIDI map file?');
    }

    const decoded = decodeNSKeyedArchiver(plist);
    const result  = convertAumToOxi(decoded, enableAll);

    if (result.paramCount === 0) {
      throw new Error('No parameters found. The file may not be an AUM MIDI controller map.');
    }

    const oxiFilename = result.doc.id + '.oxiindef';
    const oxiContent  = JSON.stringify(result.doc);

    let precookedFilename = null;
    let precookedContent  = null;

    if (autoCC) {
      const { modified, ccCount } = assignSequentialCCs(plist);
      const baseName       = file.name.replace(/\.[^.]+$/, '');
      precookedFilename    = baseName + '_precooked.aum_midimap';
      precookedContent     = serializePlistXml(modified);
    }

    showResult({ oxiFilename, oxiContent, precookedFilename, precookedContent, result });

  } catch (err) {
    showError(err.message || 'An unknown error occurred.');
  }
}

async function saveFile(content, filename, mimeType) {
  const type = mimeType || 'application/json';
  const blob = new Blob([content], { type });

  // Web Share API (works great on iOS — lets user save to Files, AirDrop, etc.)
  if (navigator.canShare) {
    const f = new File([blob], filename, { type });
    if (navigator.canShare({ files: [f] })) {
      try {
        await navigator.share({ files: [f], title: filename });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return; // user cancelled
        // Fall through to download link
      }
    }
  }

  // Standard download fallback (desktop browsers)
  const url = URL.createObjectURL(blob);
  const a   = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ─── CC warning UI helpers ────────────────────────────────────────────────────

function buildWarningsHtml(warnings) {
  if (!warnings || !warnings.length) return '';

  const reserved = warnings.filter(w => w.level === 'reserved');
  const soft     = warnings.filter(w => w.level === 'soft');

  const items = [
    ...reserved.map(w =>
      `<div class="cc-warn-item cc-warn-reserved">
        <span class="cc-warn-badge">&#9888; CC ${w.cc}</span>
        <span class="cc-warn-body"><strong>${escHtml(w.param)}</strong> &mdash; ${escHtml(w.desc)}</span>
       </div>`),
    ...soft.map(w =>
      `<div class="cc-warn-item cc-warn-soft">
        <span class="cc-warn-badge">&#9432; CC ${w.cc}</span>
        <span class="cc-warn-body"><strong>${escHtml(w.param)}</strong> &mdash; ${escHtml(w.desc)}</span>
       </div>`),
  ].join('');

  const parts = [];
  if (reserved.length) parts.push(`${reserved.length} reserved`);
  if (soft.length)     parts.push(`${soft.length} conventional`);

  return `<div class="cc-warnings">
    <div class="cc-warnings-header">
      <span>CC Mapping Warnings</span><span class="cc-warnings-count">${escHtml(parts.join(', '))}</span>
    </div>
    ${items}
  </div>`;
}

// ─── UI ────────────────────────────────────────────────────────────────────────

const dropZone   = document.getElementById('drop-zone');
const dropContent = document.getElementById('drop-content');
const dropLoading = document.getElementById('drop-loading');
const resultZone = document.getElementById('result-zone');
const fileInput  = document.getElementById('file-input');

function showLoading() {
  dropContent.hidden = true;
  dropLoading.hidden = false;
  resultZone.hidden  = true;
  resultZone.innerHTML = '';
}

const DL_ICON = `<svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
  <path d="M9 2v9m0 0-3-3m3 3 3-3M3 13h12" stroke="currentColor" stroke-width="1.8"
        stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

function showResult({ oxiFilename, oxiContent, precookedFilename, precookedContent, result }) {
  dropContent.hidden = false;
  dropLoading.hidden = true;

  const { doc, mappedCount, paramCount, prefix, ccWarnings } = result;
  const warningsHtml = buildWarningsHtml(ccWarnings);

  const prefixHtml = prefix
    ? `<div class="detail-row"><span>Namespace prefix</span><strong><code>${prefix}</code> stripped</strong></div>`
    : '';

  const precookedRow = precookedFilename
    ? `<div class="detail-row"><span>Precooked AUM</span><strong><code>${escHtml(precookedFilename)}</code></strong></div>`
    : '';

  const precookedBtn = precookedFilename
    ? `<button class="btn btn-success" id="dl-precooked">
         ${DL_ICON}Save ${escHtml(precookedFilename)}
       </button>`
    : '';

  resultZone.hidden = false;
  resultZone.innerHTML = `
    <div class="result-card success" role="alert">
      <div class="result-icon" aria-hidden="true">
        <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
          <circle cx="20" cy="20" r="20" fill="rgba(34,197,94,0.15)"/>
          <polyline points="11,21 17,27 29,14" stroke="#22c55e" stroke-width="2.5"
                    stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
      <h2 class="result-title">Conversion complete</h2>
      <div class="result-details">
        <div class="detail-row"><span>Instrument</span><strong>${escHtml(doc.name)}</strong></div>
        <div class="detail-row"><span>Parameters</span><strong>${paramCount}</strong></div>
        <div class="detail-row"><span>Mapped CCs</span><strong>${mappedCount}</strong></div>
        ${prefixHtml}
        ${precookedRow}
        <div class="detail-row"><span>OXI file</span><strong><code>${escHtml(oxiFilename)}</code></strong></div>
      </div>
      ${warningsHtml}
      ${precookedBtn}
      <button class="btn btn-success" id="dl-oxi">
        ${DL_ICON}Save ${escHtml(oxiFilename)}
      </button>
      <button class="btn btn-ghost" id="reset-btn">Convert another file</button>
    </div>`;

  if (precookedFilename) {
    document.getElementById('dl-precooked').addEventListener('click',
      () => saveFile(precookedContent, precookedFilename, 'application/xml'));
  }
  document.getElementById('dl-oxi').addEventListener('click',
    () => saveFile(oxiContent, oxiFilename));
  document.getElementById('reset-btn').addEventListener('click', reset);
  resultZone.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function showError(msg) {
  dropContent.hidden = false;
  dropLoading.hidden = true;
  resultZone.hidden  = false;
  resultZone.innerHTML = `
    <div class="result-card error" role="alert">
      <div class="result-icon" aria-hidden="true">
        <svg width="40" height="40" viewBox="0 0 40 40" fill="none">
          <circle cx="20" cy="20" r="20" fill="rgba(248,113,113,0.15)"/>
          <line x1="13" y1="13" x2="27" y2="27" stroke="#f87171" stroke-width="2.5" stroke-linecap="round"/>
          <line x1="27" y1="13" x2="13" y2="27" stroke="#f87171" stroke-width="2.5" stroke-linecap="round"/>
        </svg>
      </div>
      <h2 class="result-title">Conversion failed</h2>
      <p class="error-msg">${escHtml(msg)}</p>
      <button class="btn btn-ghost" id="reset-btn">Try again</button>
    </div>`;
  document.getElementById('reset-btn').addEventListener('click', reset);
  resultZone.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function reset() {
  dropContent.hidden   = false;
  dropLoading.hidden   = true;
  resultZone.hidden    = true;
  resultZone.innerHTML = '';
  fileInput.value      = '';
  dropZone.classList.remove('drag-over');
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Event wiring ──────────────────────────────────────────────────────────────

fileInput.addEventListener('change', e => {
  const file = e.target.files[0];
  if (file) processFile(file);
});

document.getElementById('auto-cc').addEventListener('change', function () {
  document.getElementById('auto-cc-hint').textContent = this.checked
    ? 'Also saves a modified .aum_midimap with sequential CCs pre-filled'
    : 'Auto-assign CC: not enabled';

  const enableAllEl    = document.getElementById('enable-all');
  const enableAllLabel = document.getElementById('enable-all-label');
  if (!this.checked) {
    enableAllEl.checked  = false;
    enableAllEl.disabled = true;
    enableAllLabel.style.opacity = '';
    document.getElementById('enable-all-hint').textContent = 'Requires auto-assign CC';
  } else {
    enableAllEl.disabled = false;
    enableAllLabel.style.opacity = '';
  }
});

document.getElementById('enable-all').addEventListener('change', function () {
  document.getElementById('enable-all-hint').textContent = this.checked
    ? 'All parameters included regardless of AUM enabled state'
    : 'Only enabled AUM mappings will be included';
});

// Drag-and-drop on the entire document
let dragCounter = 0;

document.addEventListener('dragenter', e => {
  e.preventDefault();
  dragCounter++;
  dropZone.classList.add('drag-over');
});

document.addEventListener('dragleave', () => {
  if (--dragCounter <= 0) {
    dragCounter = 0;
    dropZone.classList.remove('drag-over');
  }
});

document.addEventListener('dragover', e => e.preventDefault());

document.addEventListener('drop', e => {
  e.preventDefault();
  dragCounter = 0;
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) processFile(file);
});

// Tap/click anywhere on the drop zone also opens file picker
dropZone.addEventListener('click', e => {
  if (e.target.closest('label') || e.target === fileInput) return;
  fileInput.click();
});

// Service worker registration
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
