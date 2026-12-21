/*!
 * Lessons in Love Web Viewer - Pure Client-Side Ren'Py Save Parser & Branch Engine
 * Supports:
 *   1. Zero-dependency ZIP extraction (Stored + Deflate via DecompressionStream)
 *   2. Python Pickle Protocol 0..5 safe deserializer for Ren'Py `.save` and `persistent`
 *   3. Ren'Py condition evaluator & var mutation simulator aligned with game logic
 */
(function (rootScope, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (rootScope) {
    rootScope.LilSaveEngine = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const textDecoderUtf8 = new TextDecoder("utf-8", { fatal: false });
  const textDecoderLatin1 = new TextDecoder("latin1");

  // ==================== 1. Web Streams Decompression ====================
  async function decompressBytes(u8, format) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前浏览器不支持 DecompressionStream，请升级 Chrome / Edge / Safari 或安卓 WebView。");
    }
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();

    const writePromise = writer.write(u8).then(() => writer.close()).catch((err) => err);
    const chunks = [];
    let totalLen = 0;
    let readErr = null;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(value);
          totalLen += value.byteLength;
        }
      }
    } catch (err) {
      readErr = err;
    }
    const writeErr = await writePromise;
    const err = readErr || (writeErr instanceof Error ? writeErr : null);
    if (err) {
      const msg = String(err.message || err);
      // Ren'Py `persistent` appends trailing base64 signature bytes after the zlib stream ends.
      if (!(totalLen > 0 && /trailing|junk/i.test(msg))) {
        throw err;
      }
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  function uint8ToBase64(u8) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    if (typeof btoa === "function") return btoa(bin);
    if (typeof Buffer !== "undefined") return Buffer.from(u8).toString("base64");
    throw new Error("Base64 encoder unavailable");
  }

  // ==================== 2. Minimal Zero-Dependency ZIP Reader ====================
  function toUint8(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new Error("Unsupported binary input type");
  }

  function readU16LE(u8, pos) {
    return u8[pos] | (u8[pos + 1] << 8);
  }
  function readU32LE(u8, pos) {
    return (u8[pos] | (u8[pos + 1] << 8) | (u8[pos + 2] << 16) | (u8[pos + 3] << 24)) >>> 0;
  }
  function readI32LE(u8, pos) {
    return u8[pos] | (u8[pos + 1] << 8) | (u8[pos + 2] << 16) | (u8[pos + 3] << 24);
  }

  function findEocdOffset(u8) {
    const minPos = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minPos; i--) {
      if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
        const commentLen = readU16LE(u8, i + 20);
        if (i + 22 + commentLen === u8.length) return i;
      }
    }
    // Fallback without strict comment length check
    for (let i = u8.length - 22; i >= minPos; i--) {
      if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) return i;
    }
    return -1;
  }

  async function extractZipEntries(bufferLike, wantedNames) {
    const u8 = toUint8(bufferLike);
    const eocd = findEocdOffset(u8);
    if (eocd < 0) throw new Error("文件不是有效的 ZIP / Ren'Py .save 存档格式。");
    const totalEntries = readU16LE(u8, eocd + 10);
    const cdOffset = readU32LE(u8, eocd + 16);
    const wanted = wantedNames ? new Set(wantedNames) : null;

    const entries = {};
    let ptr = cdOffset;
    for (let idx = 0; idx < totalEntries; idx++) {
      if (readU32LE(u8, ptr) !== 0x02014b50) break;
      const compMethod = readU16LE(u8, ptr + 10);
      const compSize = readU32LE(u8, ptr + 20);
      const nameLen = readU16LE(u8, ptr + 28);
      const extraLen = readU16LE(u8, ptr + 30);
      const commentLen = readU16LE(u8, ptr + 32);
      const localHeaderOff = readU32LE(u8, ptr + 42);
      const fileName = textDecoderUtf8.decode(u8.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;

      if (wanted && !wanted.has(fileName)) continue;

      if (readU32LE(u8, localHeaderOff) !== 0x04034b50) {
        throw new Error(`ZIP 条目 ${fileName} 本地文件头损坏`);
      }
      const lNameLen = readU16LE(u8, localHeaderOff + 26);
      const lExtraLen = readU16LE(u8, localHeaderOff + 28);
      const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
      const rawSlice = u8.subarray(dataStart, dataStart + compSize);

      if (compMethod === 0) {
        entries[fileName] = new Uint8Array(rawSlice);
      } else if (compMethod === 8) {
        entries[fileName] = await decompressBytes(rawSlice, "deflate-raw");
      } else {
        throw new Error(`不支持的 ZIP 压缩方式 (${compMethod})：${fileName}`);
      }
    }
    return entries;
  }

  // ==================== 3. Pure-JS Python Pickle Decoder (Proto 0..5) ====================
  const RE_SAFE_OBJ = Symbol("PyObj");

  function makePyObj(clsName, args) {
    return {
      [RE_SAFE_OBJ]: true,
      __cls__: clsName,
      __args__: args || [],
      __state__: null,
    };
  }

  function resolvePickleClass(moduleName, attrName) {
    const full = `${moduleName}.${attrName}`;
    if (
      full === "renpy.revertable.RevertableDict" ||
      full === "collections.OrderedDict" ||
      full === "builtins.dict"
    ) {
      return { kind: "dict_cls", full };
    }
    if (full === "collections.defaultdict") {
      return { kind: "defaultdict_cls", full };
    }
    if (full === "renpy.revertable.RevertableList" || full === "builtins.list") {
      return { kind: "list_cls", full };
    }
    if (full === "renpy.revertable.RevertableSet" || full === "builtins.set") {
      return { kind: "set_cls", full };
    }
    if (full === "builtins.frozenset") {
      return { kind: "frozenset_cls", full };
    }
    if (full === "copyreg._reconstructor" || full === "copy_reg._reconstructor") {
      return { kind: "reconstructor", full };
    }
    if (full === "builtins.getattr") {
      return { kind: "getattr", full };
    }
    if (full === "renpy.rollback.deleted") {
      return { kind: "deleted", full };
    }
    return { kind: "class_ref", full };
  }

  function constructClassInstance(clsRef, args) {
    if (!clsRef) return makePyObj("unknown", args);
    if (clsRef.kind === "dict_cls" || clsRef.kind === "defaultdict_cls") return {};
    if (clsRef.kind === "list_cls") return Array.isArray(args && args[0]) ? args[0].slice() : [];
    if (clsRef.kind === "set_cls" || clsRef.kind === "frozenset_cls") return new Set(args && args[0] ? args[0] : []);
    if (clsRef.kind === "reconstructor") {
      const targetCls = args && args[0];
      return constructClassInstance(targetCls, []);
    }
    if (clsRef.kind === "getattr") {
      return { __getattr__: true, obj: args[0], name: args[1] };
    }
    if (clsRef.kind === "deleted") {
      return { __deleted__: true };
    }
    return makePyObj(clsRef.full || String(clsRef), args);
  }

  function unpickle(bufferLike) {
    const u8 = toUint8(bufferLike);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = 0;
    const stack = [];
    const metastack = [];
    const memo = Object.create(null);

    function readLine() {
      let end = pos;
      while (end < u8.length && u8[end] !== 0x0a) end++;
      const line = textDecoderLatin1.decode(u8.subarray(pos, end)).replace(/\r$/, "");
      pos = end < u8.length ? end + 1 : end;
      return line;
    }

    function readSignedIntLE(nBytes) {
      if (nBytes === 0) return 0;
      let val = 0n;
      for (let i = 0; i < nBytes; i++) {
        val |= BigInt(u8[pos + i]) << BigInt(8 * i);
      }
      const signBit = 1n << BigInt(8 * nBytes - 1);
      if (val & signBit) {
        val -= 1n << BigInt(8 * nBytes);
      }
      pos += nBytes;
      if (val <= BigInt(Number.MAX_SAFE_INTEGER) && val >= BigInt(Number.MIN_SAFE_INTEGER)) {
        return Number(val);
      }
      return val.toString();
    }

    function readU64AsNumber() {
      const lo = view.getUint32(pos, true);
      const hi = view.getUint32(pos + 4, true);
      pos += 8;
      return hi * 4294967296 + lo;
    }

    function popMark() {
      const markIdx = metastack.pop();
      const items = stack.splice(markIdx);
      return items;
    }

    function assignDictKey(target, k, v) {
      if (target && typeof target === "object" && !(target instanceof Set)) {
        const keyStr =
          typeof k === "string" || typeof k === "number" || typeof k === "boolean"
            ? String(k)
            : Array.isArray(k)
              ? k.join(",")
              : String(k);
        target[keyStr] = v;
      }
    }

    let memoNextId = 0;
    function memoPut(key, val) {
      memo[key] = val;
    }

    while (pos < u8.length) {
      const op = u8[pos++];
      switch (op) {
        case 0x80: // PROTO
          pos += 1;
          break;
        case 0x95: // FRAME
          pos += 8;
          break;
        case 0x2e: // STOP '.'
          return stack.pop();
        case 0x28: // MARK '('
          metastack.push(stack.length);
          break;
        case 0x30: // POP '0'
          stack.pop();
          break;
        case 0x31: // POP_MARK '1'
          popMark();
          break;
        case 0x32: // DUP '2'
          stack.push(stack[stack.length - 1]);
          break;
        case 0x4e: // NONE 'N'
          stack.push(null);
          break;
        case 0x88: // NEWTRUE
          stack.push(true);
          break;
        case 0x89: // NEWFALSE
          stack.push(false);
          break;
        case 0x49: { // INT 'I'
          const line = readLine();
          if (line === "01") stack.push(true);
          else if (line === "00") stack.push(false);
          else stack.push(parseInt(line, 10));
          break;
        }
        case 0x4a: { // BININT 'J'
          const v = view.getInt32(pos, true);
          pos += 4;
          stack.push(v);
          break;
        }
        case 0x4b: // BININT1 'K'
          stack.push(u8[pos++]);
          break;
        case 0x4d: { // BININT2 'M'
          const v = view.getUint16(pos, true);
          pos += 2;
          stack.push(v);
          break;
        }
        case 0x4c: { // LONG 'L'
          const line = readLine().replace(/L$/i, "");
          const bi = BigInt(line);
          stack.push(bi <= BigInt(Number.MAX_SAFE_INTEGER) && bi >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(bi) : line);
          break;
        }
        case 0x8a: { // LONG1
          const n = u8[pos++];
          stack.push(readSignedIntLE(n));
          break;
        }
        case 0x8b: { // LONG4
          const n = view.getInt32(pos, true);
          pos += 4;
          stack.push(readSignedIntLE(n));
          break;
        }
        case 0x46: // FLOAT 'F'
          stack.push(parseFloat(readLine()));
          break;
        case 0x47: { // BINFLOAT 'G'
          const v = view.getFloat64(pos, false);
          pos += 8;
          stack.push(v);
          break;
        }
        case 0x53: { // STRING 'S'
          let line = readLine();
          if ((line.startsWith("'") && line.endsWith("'")) || (line.startsWith('"') && line.endsWith('"'))) {
            line = line.slice(1, -1);
          }
          stack.push(line);
          break;
        }
        case 0x54: { // BINSTRING 'T'
          const len = view.getInt32(pos, true);
          pos += 4;
          stack.push(textDecoderLatin1.decode(u8.subarray(pos, pos + len)));
          pos += len;
          break;
        }
        case 0x55: { // SHORT_BINSTRING 'U'
          const len = u8[pos++];
          stack.push(textDecoderLatin1.decode(u8.subarray(pos, pos + len)));
          pos += len;
          break;
        }
        case 0x56: // UNICODE 'V'
          stack.push(readLine());
          break;
        case 0x58: { // BINUNICODE 'X'
          const len = view.getUint32(pos, true);
          pos += 4;
          stack.push(textDecoderUtf8.decode(u8.subarray(pos, pos + len)));
          pos += len;
          break;
        }
        case 0x8c: { // SHORT_BINUNICODE
          const len = u8[pos++];
          stack.push(textDecoderUtf8.decode(u8.subarray(pos, pos + len)));
          pos += len;
          break;
        }
        case 0x8d: { // BINUNICODE8
          const len = readU64AsNumber();
          stack.push(textDecoderUtf8.decode(u8.subarray(pos, pos + len)));
          pos += len;
          break;
        }
        case 0x43: { // SHORT_BINBYTES 'C'
          const len = u8[pos++];
          stack.push(u8.slice(pos, pos + len));
          pos += len;
          break;
        }
        case 0x42: { // BINBYTES 'B'
          const len = view.getUint32(pos, true);
          pos += 4;
          stack.push(u8.slice(pos, pos + len));
          pos += len;
          break;
        }
        case 0x8e: { // BINBYTES8
          const len = readU64AsNumber();
          stack.push(u8.slice(pos, pos + len));
          pos += len;
          break;
        }
        case 0x29: // EMPTY_TUPLE ')'
          stack.push([]);
          break;
        case 0x74: // TUPLE 't'
          stack.push(popMark());
          break;
        case 0x85: { // TUPLE1
          const a = stack.pop();
          stack.push([a]);
          break;
        }
        case 0x86: { // TUPLE2
          const b = stack.pop();
          const a = stack.pop();
          stack.push([a, b]);
          break;
        }
        case 0x87: { // TUPLE3
          const c = stack.pop();
          const b = stack.pop();
          const a = stack.pop();
          stack.push([a, b, c]);
          break;
        }
        case 0x5d: // EMPTY_LIST ']'
          stack.push([]);
          break;
        case 0x6c: // LIST 'l'
          stack.push(popMark());
          break;
        case 0x61: { // APPEND 'a'
          const v = stack.pop();
          const list = stack[stack.length - 1];
          if (Array.isArray(list)) list.push(v);
          break;
        }
        case 0x65: { // APPENDS 'e'
          const items = popMark();
          const list = stack[stack.length - 1];
          if (Array.isArray(list)) {
            for (let i = 0; i < items.length; i++) list.push(items[i]);
          }
          break;
        }
        case 0x7d: // EMPTY_DICT '}'
          stack.push({});
          break;
        case 0x64: { // DICT 'd'
          const items = popMark();
          const d = {};
          for (let i = 0; i + 1 < items.length; i += 2) {
            assignDictKey(d, items[i], items[i + 1]);
          }
          stack.push(d);
          break;
        }
        case 0x73: { // SETITEM 's'
          const v = stack.pop();
          const k = stack.pop();
          assignDictKey(stack[stack.length - 1], k, v);
          break;
        }
        case 0x75: { // SETITEMS 'u'
          const items = popMark();
          const d = stack[stack.length - 1];
          for (let i = 0; i + 1 < items.length; i += 2) {
            assignDictKey(d, items[i], items[i + 1]);
          }
          break;
        }
        case 0x8f: // EMPTY_SET
          stack.push(new Set());
          break;
        case 0x90: { // ADDITEMS
          const items = popMark();
          const s = stack[stack.length - 1];
          if (s instanceof Set) {
            for (let i = 0; i < items.length; i++) s.add(items[i]);
          } else if (Array.isArray(s)) {
            for (let i = 0; i < items.length; i++) s.push(items[i]);
          }
          break;
        }
        case 0x91: { // FROZENSET
          const items = popMark();
          stack.push(new Set(items));
          break;
        }
        case 0x70: { // PUT 'p'
          const k = readLine();
          const idx = Number(k);
          memoPut(k, stack[stack.length - 1]);
          if (Number.isInteger(idx) && idx >= memoNextId) memoNextId = idx + 1;
          break;
        }
        case 0x71: { // BINPUT 'q'
          const idx = u8[pos++];
          memoPut(String(idx), stack[stack.length - 1]);
          if (idx >= memoNextId) memoNextId = idx + 1;
          break;
        }
        case 0x72: { // LONG_BINPUT 'r'
          const idx = view.getUint32(pos, true);
          pos += 4;
          memoPut(String(idx), stack[stack.length - 1]);
          if (idx >= memoNextId) memoNextId = idx + 1;
          break;
        }
        case 0x94: { // MEMOIZE
          memoPut(String(memoNextId++), stack[stack.length - 1]);
          break;
        }
        case 0x67: { // GET 'g'
          const k = readLine();
          stack.push(memo[k]);
          break;
        }
        case 0x68: { // BINGET 'h'
          const idx = u8[pos++];
          stack.push(memo[String(idx)]);
          break;
        }
        case 0x6a: { // LONG_BINGET 'j'
          const idx = view.getUint32(pos, true);
          pos += 4;
          stack.push(memo[String(idx)]);
          break;
        }
        case 0x63: { // GLOBAL 'c'
          const mod = readLine();
          const name = readLine();
          stack.push(resolvePickleClass(mod, name));
          break;
        }
        case 0x93: { // STACK_GLOBAL
          const name = stack.pop();
          const mod = stack.pop();
          stack.push(resolvePickleClass(mod, name));
          break;
        }
        case 0x81: { // NEWOBJ
          const args = stack.pop();
          const cls = stack.pop();
          stack.push(constructClassInstance(cls, args));
          break;
        }
        case 0x92: { // NEWOBJ_EX
          const kwargs = stack.pop();
          const args = stack.pop();
          const cls = stack.pop();
          const obj = constructClassInstance(cls, args);
          if (obj && obj[RE_SAFE_OBJ]) obj.__kwargs__ = kwargs;
          stack.push(obj);
          break;
        }
        case 0x52: { // REDUCE 'R'
          const args = stack.pop();
          const fn = stack.pop();
          stack.push(constructClassInstance(fn, args));
          break;
        }
        case 0x62: { // BUILD 'b'
          const state = stack.pop();
          const inst = stack[stack.length - 1];
          if (inst && inst[RE_SAFE_OBJ]) {
            inst.__state__ = state;
          }
          break;
        }
        case 0x69: { // INST 'i'
          const mod = readLine();
          const name = readLine();
          const args = popMark();
          stack.push(constructClassInstance(resolvePickleClass(mod, name), args));
          break;
        }
        case 0x6f: { // OBJ 'o'
          const items = popMark();
          const cls = items[0];
          const args = items.slice(1);
          stack.push(constructClassInstance(cls, args));
          break;
        }
        case 0x50: // PERSID 'P'
          stack.push(readLine());
          break;
        case 0x51: // BINPERSID 'Q'
          stack.pop();
          stack.push(null);
          break;
        default:
          throw new Error(`遇到未知 Pickle 操作码 0x${op.toString(16)} @ offset ${pos - 1}`);
      }
    }
    return stack.pop();
  }

  // ==================== 4. Sanitize & Parse Ren'Py `.save` / `persistent` ====================
  function sanitizeValue(val, depth) {
    if (depth > 3) return undefined;
    if (val === null || typeof val === "boolean" || typeof val === "number" || typeof val === "string") {
      return val;
    }
    if (val instanceof Set) {
      const arr = [];
      for (const item of val) {
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") arr.push(item);
        if (arr.length >= 2000) break;
      }
      return arr;
    }
    if (Array.isArray(val)) {
      if (val.length > 500) return undefined;
      const arr = [];
      for (let i = 0; i < val.length; i++) {
        const s = sanitizeValue(val[i], depth + 1);
        if (s !== undefined) arr.push(s);
      }
      return arr;
    }
    if (typeof val === "object") {
      if (val[RE_SAFE_OBJ]) {
        // Keep compact read-only summary for Event / Contact
        if (val.__cls__ === "store.Event" && val.__state__) {
          return {
            __cls__: "Event",
            var_name: val.__state__.var_name || "",
            name: val.__state__.name || "",
            completed: Boolean(val.__state__.completed),
            ready: Boolean(val.__state__.ready),
            missed: Boolean(val.__state__.missed),
          };
        }
        if (val.__cls__ === "store.Contact" && val.__state__) {
          return {
            __cls__: "Contact",
            tag: val.__state__.tag || "",
            love: Number(val.__state__.love || 0),
            lust: Number(val.__state__.lust || 0),
          };
        }
        return undefined;
      }
      const keys = Object.keys(val);
      if (keys.length > 200) return undefined;
      const out = {};
      for (const k of keys) {
        const sv = sanitizeValue(val[k], depth + 1);
        if (sv !== undefined) out[k] = sv;
      }
      return out;
    }
    return undefined;
  }

  function extractCharacterStats(storeVars) {
    const knownOrder = [
      ["maya", "Maya"], ["ami", "Ami"], ["ayane", "Ayane"], ["chika", "Chika"],
      ["rin", "Rin"], ["futaba", "Futaba"], ["makoto", "Makoto"], ["molly", "Molly"],
      ["miku", "Miku"], ["tsuneyo", "Tsuneyo"], ["sara", "Sara"], ["yumi", "Yumi"],
      ["touka", "Touka"], ["yasu", "Yasu"], ["haruka", "Haruka"], ["kirin", "Kirin"],
      ["karin", "Karin"], ["noriko", "Noriko"], ["oto", "Otoha"], ["nodoka", "Nodoka"],
      ["io", "Io"], ["utako", "Utako"], ["wakana", "Wakana"], ["nika", "Nika"],
      ["rika", "Rika"], ["osako", "Osako"], ["imani", "Imani"], ["kaori", "Kaori"],
      ["yuki", "Yuki"], ["chinami", "Chinami"], ["maki", "Maki"], ["sakaki", "Sakaki"],
    ];
    const stats = [];
    for (const [prefix, display] of knownOrder) {
      const loveKey = prefix + "_love";
      const lustKey = prefix + "_lust";
      const ptKey = (prefix === "oto" ? "otoha" : prefix) + "point";
      const hasLove = typeof storeVars[loveKey] === "number";
      const hasLust = typeof storeVars[lustKey] === "number";
      const hasPt = typeof storeVars[ptKey] === "number";
      if (hasLove || hasLust || hasPt) {
        stats.push({
          id: prefix,
          name: display,
          love: hasLove ? storeVars[loveKey] : null,
          lust: hasLust ? storeVars[lustKey] : null,
          point: hasPt ? storeVars[ptKey] : null,
        });
      }
    }
    return stats;
  }

  function parseRenpySlotIdFromFileName(fileName) {
    const bn = String(fileName || "").split(/[\\/]/).pop() || "";
    if (/^_(?:reload|tracesave)/i.test(bn)) {
      return { slotId: "", page: "", slotNum: 0, isInternal: true };
    }
    let m = /^([1-9])-([1-6])(?:[-_.].*)?\.save$/i.exec(bn);
    if (m) return { slotId: `${m[1]}-${m[2]}`, page: m[1], slotNum: Number(m[2]), isInternal: false };
    m = /^auto-([1-6])(?:[-_.].*)?\.save$/i.exec(bn);
    if (m) return { slotId: `A-${m[1]}`, page: "A", slotNum: Number(m[1]), isInternal: false };
    m = /^quick-([1-6])(?:[-_.].*)?\.save$/i.exec(bn);
    if (m) return { slotId: `Q-${m[1]}`, page: "Q", slotNum: Number(m[1]), isInternal: false };
    return { slotId: "", page: "", slotNum: 0, isInternal: false };
  }

  async function parseSaveFile(bufferLike, fileName = "save.save") {
    const entries = await extractZipEntries(bufferLike, [
      "json", "extra_info", "renpy_version", "screenshot.png", "log",
    ]);
    if (!entries.log) {
      throw new Error("存档缺少核心 log 数据，可能不是有效的 Ren'Py .save 文件。");
    }

    let metaJson = {};
    if (entries.json) {
      try {
        metaJson = JSON.parse(textDecoderUtf8.decode(entries.json));
      } catch (_) {}
    }
    const renpyVersionStr = entries.renpy_version ? textDecoderUtf8.decode(entries.renpy_version).trim() : "";
    const extraInfo = entries.extra_info ? textDecoderUtf8.decode(entries.extra_info).trim() : "";
    const screenshotDataUrl = entries["screenshot.png"]
      ? "data:image/png;base64," + uint8ToBase64(entries["screenshot.png"])
      : "";

    let logBytes = entries.log;
    // Some older/custom Ren'Py builds wrap log with zlib 0x78
    if (logBytes[0] === 0x78 && (logBytes[1] === 0x9c || logBytes[1] === 0xda || logBytes[1] === 0x01)) {
      try {
        logBytes = await decompressBytes(logBytes, "deflate");
      } catch (_) {}
    }

    const rootTuple = unpickle(logBytes);
    const roots = Array.isArray(rootTuple) ? (rootTuple[0] || {}) : (rootTuple && rootTuple.__state__ && rootTuple.__state__.roots) || {};
    const logObj = Array.isArray(rootTuple) ? rootTuple[1] : rootTuple;

    const storeVars = {};
    let totalStoreEntries = 0;
    for (const [k, v] of Object.entries(roots)) {
      if (!k.startsWith("store.")) continue;
      totalStoreEntries++;
      const varName = k.slice(6);
      if (varName.startsWith("_")) continue;
      const sv = sanitizeValue(v, 0);
      if (sv !== undefined) storeVars[varName] = sv;
    }

    // Extract current script file/line hint, recent labels, active scene & dialogue history
    const slotInfo = parseRenpySlotIdFromFileName(fileName);
    let currentLocation = null;
    let currentScene = "";
    const recentLabels = [];
    try {
      const ctx = logObj && logObj.__state__ && logObj.__state__.current && logObj.__state__.current.__state__ && logObj.__state__.current.__state__.context;
      const cst = ctx && ctx.__state__ ? ctx.__state__ : null;
      if (cst && cst.current) {
        currentLocation = cst.current;
        if (typeof currentLocation === "string") recentLabels.push(currentLocation);
      }
      const sl = cst && cst.scene_lists && cst.scene_lists.__state__ ? cst.scene_lists.__state__ : null;
      if (sl && sl.layers && Array.isArray(sl.layers.master)) {
        for (const item of sl.layers.master) {
          const xs = item && item.__state__ ? item.__state__ : item;
          const nm = xs && xs.name ? xs.name : (Array.isArray(item) ? item[0] : null);
          if (Array.isArray(nm) && nm[0]) { currentScene = String(nm[0]); break; }
          if (typeof nm === "string") { currentScene = nm; break; }
        }
      }
      const rbLog = logObj && logObj.__state__ && logObj.__state__.log;
      if (Array.isArray(rbLog)) {
        for (let i = rbLog.length - 1; i >= 0 && recentLabels.length < 12; i--) {
          const c = rbLog[i] && rbLog[i].__state__ && rbLog[i].__state__.context && rbLog[i].__state__.context.__state__ && rbLog[i].__state__.context.__state__.current;
          if (typeof c === "string" && !recentLabels.includes(c)) recentLabels.push(c);
        }
      }
    } catch (_) {}

    const currentFile = (Array.isArray(currentLocation) && typeof currentLocation[0] === "string")
      ? currentLocation[0].replace(/\\/g, "/").toLowerCase()
      : "";
    const recentHistory = [];
    try {
      const histRaw = roots["store._history_list"];
      if (Array.isArray(histRaw)) {
        const startIdx = Math.max(0, histRaw.length - 12);
        for (let i = startIdx; i < histRaw.length; i++) {
          const st = histRaw[i] && histRaw[i].__state__ ? histRaw[i].__state__ : histRaw[i];
          if (st && (st.what || st.who)) {
            recentHistory.push({
              who: st.who ? String(st.who) : "",
              what: st.what ? String(st.what) : "",
            });
          }
        }
      }
    } catch (_) {}

    const weekdayNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const dayNum = typeof storeVars.day === "number" ? storeVars.day : null;
    const totaldays = typeof storeVars.totaldays === "number" ? storeVars.totaldays : null;
    const chapterHint = storeVars.chap4active ? "Chapter 4" : (storeVars.chapthreeactive ? "Chapter 3" : (storeVars.day271 ? "Chapter 2" : "Chapter 1"));
    const weekdayLabel = dayNum !== null ? (weekdayNames[((dayNum % 7) + 7) % 7] || "") : "";

    return {
      kind: "save",
      fileName,
      slotIdHint: slotInfo.slotId,
      slotPageHint: slotInfo.page,
      isInternalSave: slotInfo.isInternal,
      gameVersion: metaJson._version || "",
      renpyVersion: renpyVersionStr,
      playtime: Number(metaJson.playtime || metaJson._game_runtime || 0),
      ctime: Number(metaJson._ctime || 0),
      saveName: metaJson._save_name || extraInfo || "",
      screenshotDataUrl,
      totalStoreEntries,
      varCount: Object.keys(storeVars).length,
      day: dayNum,
      weekdayLabel,
      totaldays,
      chapterHint,
      currentLocation,
      currentFile,
      recentLabels,
      currentScene,
      recentHistory,
      bonus: typeof storeVars.bonus === "boolean" ? storeVars.bonus : null,
      charStats: extractCharacterStats(storeVars),
      storeVars,
    };
  }

  async function parsePersistentFile(bufferLike, fileName = "persistent") {
    const raw = toUint8(bufferLike);
    let data = raw;
    try {
      data = await decompressBytes(raw, "deflate");
    } catch (_) {
      // Fallback if already raw pickle
    }
    const obj = unpickle(data);
    const st = (obj && obj.__state__ && typeof obj.__state__ === "object") ? obj.__state__ : (obj && typeof obj === "object" ? obj : {});
    const vars = {};
    const seenLabels = [];
    for (const [k, v] of Object.entries(st)) {
      if (k === "_seen_ever" && v && typeof v === "object") {
        for (const lb of Object.keys(v)) {
          if (typeof lb === "string" && !lb.startsWith("(")) seenLabels.push(lb);
        }
        continue;
      }
      if (k.startsWith("_")) continue;
      const sv = sanitizeValue(v, 0);
      if (sv !== undefined) vars[k] = sv;
    }
    return {
      kind: "persistent",
      fileName,
      varCount: Object.keys(vars).length,
      seenLabelsCount: seenLabels.length,
      seenLabels: seenLabels.slice(0, 3000),
      persistentVars: vars,
    };
  }

  // ==================== 5. Ren'Py Python Condition Evaluator & Var Mutator ====================
  const KEYWORDS = new Set(["and", "or", "not", "in", "is", "True", "False", "None", "if", "else"]);

  function tokenizeExpr(expr) {
    const tokens = [];
    let i = 0;
    const n = expr.length;
    while (i < n) {
      const ch = expr[i];
      if (/\s/.test(ch)) { i++; continue; }
      // Strings
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        let str = "";
        while (i < n && expr[i] !== quote) {
          if (expr[i] === "\\" && i + 1 < n) {
            i++;
            const esc = expr[i];
            if (esc === "n") str += "\n";
            else if (esc === "t") str += "\t";
            else str += esc;
          } else {
            str += expr[i];
          }
          i++;
        }
        i++; // closing quote
        tokens.push({ t: "str", v: str });
        continue;
      }
      // Numbers
      if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(expr[i + 1]))) {
        let j = i;
        while (j < n && /[0-9._]/.test(expr[j])) j++;
        const raw = expr.slice(i, j).replace(/_/g, "");
        tokens.push({ t: "num", v: raw.includes(".") ? parseFloat(raw) : parseInt(raw, 10) });
        i = j;
        continue;
      }
      // Identifiers / Keywords
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(expr[j])) j++;
        const word = expr.slice(i, j);
        if (word === "True") tokens.push({ t: "bool", v: true });
        else if (word === "False") tokens.push({ t: "bool", v: false });
        else if (word === "None") tokens.push({ t: "none", v: null });
        else if (KEYWORDS.has(word)) tokens.push({ t: "kw", v: word });
        else tokens.push({ t: "id", v: word });
        i = j;
        continue;
      }
      // Multi-char operators
      const two = expr.slice(i, i + 2);
      if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "//" || two === "**") {
        tokens.push({ t: "op", v: two });
        i += 2;
        continue;
      }
      if ("<>+-*/%()[],.:".includes(ch)) {
        tokens.push({ t: "op", v: ch });
        i++;
        continue;
      }
      throw new Error(`Unsupported char '${ch}' in expr`);
    }
    return tokens;
  }

  function isTruthy(v) {
    if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    if (v instanceof Set) return v.size > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return Boolean(v);
  }

  function pyIn(a, b) {
    if (b == null) return false;
    if (typeof b === "string") return b.includes(String(a));
    if (Array.isArray(b)) return b.some((x) => x === a);
    if (b instanceof Set) return b.has(a);
    if (typeof b === "object") return Object.prototype.hasOwnProperty.call(b, String(a));
    return false;
  }

  function parseConditionExpr(rawCond) {
    let s = String(rawCond || "").trim();
    if (/^(?:if|elif)\s+/.test(s)) s = s.replace(/^(?:if|elif)\s+/, "");
    if (s.endsWith(":")) s = s.slice(0, -1).trim();
    return s;
  }

  function evalExpression(rawExpr, storeVars, persistentVars, seenSet) {
    const tokens = tokenizeExpr(rawExpr);
    if (!tokens.length) throw new Error("Empty expr");
    let idx = 0;
    const peek = () => tokens[idx] || null;
    const next = () => tokens[idx++];

    function expect(type, val) {
      const tk = peek();
      if (!tk || tk.t !== type || (val !== undefined && tk.v !== val)) {
        throw new Error(`Unexpected token near ${tk ? tk.v : "EOF"}`);
      }
      idx++;
      return tk;
    }

    function parseTernary() {
      const val = parseOr();
      const tk = peek();
      if (tk && tk.t === "kw" && tk.v === "if") {
        next();
        const cond = parseOr();
        expect("kw", "else");
        const fallback = parseTernary();
        return isTruthy(cond) ? val : fallback;
      }
      return val;
    }

    function parseOr() {
      let left = parseAnd();
      while (peek() && peek().t === "kw" && peek().v === "or") {
        next();
        const right = parseAnd();
        left = isTruthy(left) ? left : right;
      }
      return left;
    }

    function parseAnd() {
      let left = parseNot();
      while (peek() && peek().t === "kw" && peek().v === "and") {
        next();
        const right = parseNot();
        left = isTruthy(left) ? right : left;
      }
      return left;
    }

    function parseNot() {
      if (peek() && peek().t === "kw" && peek().v === "not") {
        next();
        return !isTruthy(parseNot());
      }
      return parseCompare();
    }

    function matchCmpOp() {
      const tk = peek();
      if (!tk) return null;
      if (tk.t === "op" && ["==", "!=", "<", "<=", ">", ">="].includes(tk.v)) {
        next();
        return tk.v;
      }
      if (tk.t === "kw" && tk.v === "in") {
        next();
        return "in";
      }
      if (tk.t === "kw" && tk.v === "not" && tokens[idx + 1] && tokens[idx + 1].t === "kw" && tokens[idx + 1].v === "in") {
        idx += 2;
        return "not in";
      }
      if (tk.t === "kw" && tk.v === "is") {
        next();
        if (peek() && peek().t === "kw" && peek().v === "not") {
          next();
          return "is not";
        }
        return "is";
      }
      return null;
    }

    function parseCompare() {
      let left = parseAdd();
      let op = matchCmpOp();
      if (!op) return left;
      let res = true;
      while (op) {
        const right = parseAdd();
        let stepOk = false;
        switch (op) {
          case "==": stepOk = left === right; break;
          case "!=": stepOk = left !== right; break;
          case "<": stepOk = left < right; break;
          case "<=": stepOk = left <= right; break;
          case ">": stepOk = left > right; break;
          case ">=": stepOk = left >= right; break;
          case "in": stepOk = pyIn(left, right); break;
          case "not in": stepOk = !pyIn(left, right); break;
          case "is": stepOk = left === right; break;
          case "is not": stepOk = left !== right; break;
        }
        res = res && stepOk;
        left = right;
        op = matchCmpOp();
      }
      return res;
    }

    function parseAdd() {
      let left = parseMul();
      while (peek() && peek().t === "op" && (peek().v === "+" || peek().v === "-")) {
        const op = next().v;
        const right = parseMul();
        if (op === "+") {
          left = (typeof left === "string" || typeof right === "string") ? (String(left) + String(right)) : ((left || 0) + (right || 0));
        } else {
          left = (left || 0) - (right || 0);
        }
      }
      return left;
    }

    function parseMul() {
      let left = parseUnary();
      while (peek() && peek().t === "op" && ["*", "/", "//", "%"].includes(peek().v)) {
        const op = next().v;
        const right = parseUnary();
        if (op === "*") left = left * right;
        else if (op === "/") left = left / right;
        else if (op === "//") left = Math.floor(left / right);
        else left = ((left % right) + right) % right;
      }
      return left;
    }

    function parseUnary() {
      if (peek() && peek().t === "op" && (peek().v === "+" || peek().v === "-")) {
        const op = next().v;
        const v = parseUnary();
        return op === "-" ? -v : +v;
      }
      return parsePostfix();
    }

    function parsePostfix() {
      let obj = parseAtom();
      while (peek() && peek().t === "op" && ["(", "[", "."].includes(peek().v)) {
        const op = peek().v;
        if (op === ".") {
          next();
          const attr = expect("id").v;
          if (obj && typeof obj === "object" && obj.__namespace === "renpy") {
            obj = { __renpy_fn: attr };
          } else if (obj && typeof obj === "object" && obj.__namespace === "persistent") {
            obj = Object.prototype.hasOwnProperty.call(persistentVars, attr) ? persistentVars[attr] : null;
          } else if (typeof obj === "string" || typeof obj === "boolean" || obj === null || obj === undefined) {
            const strVal = typeof obj === "string" ? obj : "";
            if (attr === "lower") obj = () => strVal.toLowerCase();
            else if (attr === "upper") obj = () => strVal.toUpperCase();
            else if (attr === "strip") obj = () => strVal.trim();
            else if (attr === "startswith") obj = (p) => strVal.startsWith(String(p || ""));
            else if (attr === "endswith") obj = (p) => strVal.endsWith(String(p || ""));
            else if (attr === "replace") obj = (a, b) => strVal.split(String(a || "")).join(String(b || ""));
            else obj = null;
          } else if (obj && typeof obj === "object") {
            obj = Object.prototype.hasOwnProperty.call(obj, attr) ? obj[attr] : null;
          } else {
            obj = null;
          }
        } else if (op === "[") {
          next();
          const k = parseTernary();
          expect("op", "]");
          if (obj == null) obj = null;
          else if (Array.isArray(obj)) {
            const ii = k < 0 ? obj.length + k : k;
            obj = obj[ii];
          } else if (typeof obj === "object") {
            obj = obj[String(k)];
          }
        } else if (op === "(") {
          next();
          const args = [];
          if (!(peek() && peek().t === "op" && peek().v === ")")) {
            args.push(parseTernary());
            while (peek() && peek().t === "op" && peek().v === ",") {
              next();
              if (peek() && peek().t === "op" && peek().v === ")") break;
              args.push(parseTernary());
            }
          }
          expect("op", ")");
          if (obj && typeof obj === "object" && obj.__renpy_fn) {
            const fn = obj.__renpy_fn;
            if (fn === "seen_label") obj = seenSet ? seenSet.has(String(args[0] || "")) : false;
            else if (fn === "in_replay") obj = false;
            else if (fn === "variant") obj = false;
            else if (fn === "showing") obj = false;
            else throw new Error("Unsupported renpy." + fn);
          } else if (typeof obj === "function") {
            obj = obj(...args);
          } else {
            throw new Error("Unsupported call");
          }
        }
      }
      return obj;
    }

    function parseAtom() {
      const tk = peek();
      if (!tk) throw new Error("Unexpected EOF");
      if (tk.t === "bool" || tk.t === "num" || tk.t === "str" || tk.t === "none") {
        next();
        return tk.v;
      }
      if (tk.t === "id") {
        next();
        const name = tk.v;
        if (name === "renpy") return { __namespace: "renpy" };
        if (name === "persistent") return { __namespace: "persistent" };
        if (name === "len") return (x) => (x == null ? 0 : (typeof x.length === "number" ? x.length : (x instanceof Set ? x.size : Object.keys(x).length)));
        if (name === "abs") return (x) => Math.abs(x);
        if (name === "int") return (x) => parseInt(x, 10) || 0;
        if (name === "str") return (x) => String(x);
        if (name === "bool") return (x) => isTruthy(x);
        if (name === "min") return (...a) => Math.min(...a);
        if (name === "max") return (...a) => Math.max(...a);
        if (Object.prototype.hasOwnProperty.call(storeVars, name)) return storeVars[name];
        return false; // Uninitialized Ren'Py default flags behave falsy / undefined
      }
      if (tk.t === "op" && tk.v === "(") {
        next();
        if (peek() && peek().t === "op" && peek().v === ")") {
          next();
          return [];
        }
        const first = parseTernary();
        if (peek() && peek().t === "op" && peek().v === ",") {
          const tupleItems = [first];
          while (peek() && peek().t === "op" && peek().v === ",") {
            next();
            if (peek() && peek().t === "op" && peek().v === ")") break;
            tupleItems.push(parseTernary());
          }
          expect("op", ")");
          return tupleItems;
        }
        expect("op", ")");
        return first;
      }
      if (tk.t === "op" && tk.v === "[") {
        next();
        const list = [];
        if (!(peek() && peek().t === "op" && peek().v === "]")) {
          list.push(parseTernary());
          while (peek() && peek().t === "op" && peek().v === ",") {
            next();
            if (peek() && peek().t === "op" && peek().v === "]") break;
            list.push(parseTernary());
          }
        }
        expect("op", "]");
        return list;
      }
      throw new Error(`Unexpected token ${tk.t}:${tk.v}`);
    }

    const result = parseTernary();
    if (idx < tokens.length) {
      throw new Error(`Trailing token ${tokens[idx].v}`);
    }
    return result;
  }

  function evalRenpyCondition(condExpr, storeVars, persistentVars, seenSet) {
    const clean = parseConditionExpr(condExpr);
    if (!clean) return { ok: false, result: null, error: "empty" };
    try {
      const val = evalExpression(clean, storeVars || {}, persistentVars || {}, seenSet);
      return { ok: true, result: isTruthy(val), rawValue: val, expr: clean };
    } catch (err) {
      return { ok: false, result: null, error: err && err.message ? err.message : String(err), expr: clean };
    }
  }

  function applyVarMutation(node, envStore, persistentVars, seenSet) {
    if (!node || node.k !== "var_change" || node.vk !== "assign" || !node.vn || !node.op) return false;
    // Ignore attributes like x.y = ... if vn doesn't look like simple var
    if (!/^[a-zA-Z_]\w*$/.test(node.vn)) return false;
    const rhs = evalExpressionSafe(node.rh, envStore, persistentVars, seenSet);
    if (!rhs.ok) return false;
    const cur = Object.prototype.hasOwnProperty.call(envStore, node.vn) ? envStore[node.vn] : 0;
    if (node.op === "=") envStore[node.vn] = rhs.val;
    else if (node.op === "+=") envStore[node.vn] = (typeof cur === "number" ? cur : Number(cur || 0)) + Number(rhs.val || 0);
    else if (node.op === "-=") envStore[node.vn] = (typeof cur === "number" ? cur : Number(cur || 0)) - Number(rhs.val || 0);
    else if (node.op === "*=") envStore[node.vn] = (typeof cur === "number" ? cur : Number(cur || 0)) * Number(rhs.val || 0);
    else return false;
    return true;
  }

  function evalExpressionSafe(rawExpr, storeVars, persistentVars, seenSet) {
    if (rawExpr == null) return { ok: false };
    try {
      const val = evalExpression(String(rawExpr).trim(), storeVars || {}, persistentVars || {}, seenSet);
      return { ok: true, val };
    } catch (_) {
      return { ok: false };
    }
  }

  /**
   * Evaluate all branches and conditional menu choices in an event against a save state.
   * Tracks active/inactive if/elif/else chains per indentation depth (`dp`) so skipped
   * branches do not execute variable mutations or wrongly mark later blocks as matched.
   */
  function evaluateEventWithSave(ev, baseStore, persistentVars, seenSet) {
    const env = Object.assign({}, baseStore || {});
    const pVars = persistentVars || {};
    const branchDecisions = new Map(); // nodeIdx -> { status: "matched"|"skipped"|"unknown", expr, error }
    const choiceDecisions = new Map(); // nodeIdx -> { status: "matched"|"skipped"|"unknown", expr }

    // Depth stack: dp -> { active: boolean|null (whether we are inside a taken branch at dp+1), chainTaken: boolean|null (whether any if/elif in current chain at dp matched), unknownChain: boolean }
    const depthChain = new Map();
    const activeAtDepth = new Map(); // dp -> true | false | null (null = unknown)

    function isParentChainActive(dp) {
      for (let d = 1; d <= dp; d++) {
        const st = activeAtDepth.get(d);
        if (st === false) return false;
        if (st === null) return null;
      }
      return true;
    }

    function clearDeeper(dp) {
      for (const k of Array.from(depthChain.keys())) {
        if (k > dp) depthChain.delete(k);
      }
      for (const k of Array.from(activeAtDepth.keys())) {
        if (k > dp) activeAtDepth.delete(k);
      }
    }

    const nodes = (ev && ev.nodes) || [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const dp = n.dp || 0;
      clearDeeper(dp + (n.k === "branch_open" ? 0 : 0));

      if (n.k === "branch_open") {
        clearDeeper(dp);
        const bw = (n.bw || "").toLowerCase();
        const parentState = isParentChainActive(dp);

        if (bw === "if") {
          if (parentState === false) {
            depthChain.set(dp, { taken: true, unknown: false });
            activeAtDepth.set(dp + 1, false);
            branchDecisions.set(i, { status: "skipped", reason: "父级分支未触发" });
          } else {
            const res = evalRenpyCondition(n.c, env, pVars, seenSet);
            if (!res.ok) {
              depthChain.set(dp, { taken: false, unknown: true });
              activeAtDepth.set(dp + 1, null);
              branchDecisions.set(i, { status: "unknown", expr: res.expr, error: res.error });
            } else if (res.result) {
              depthChain.set(dp, { taken: true, unknown: false });
              activeAtDepth.set(dp + 1, parentState === true ? true : null);
              branchDecisions.set(i, { status: parentState === true ? "matched" : "unknown", expr: res.expr });
            } else {
              depthChain.set(dp, { taken: false, unknown: false });
              activeAtDepth.set(dp + 1, false);
              branchDecisions.set(i, { status: "skipped", expr: res.expr });
            }
          }
        } else if (bw === "elif") {
          const prev = depthChain.get(dp) || { taken: false, unknown: true };
          if (parentState === false || prev.taken) {
            activeAtDepth.set(dp + 1, false);
            branchDecisions.set(i, { status: "skipped", reason: prev.taken ? "同组前序分支已命中" : "父级分支未触发" });
          } else if (prev.unknown) {
            const res = evalRenpyCondition(n.c, env, pVars, seenSet);
            if (res.ok && !res.result) {
              activeAtDepth.set(dp + 1, false);
              branchDecisions.set(i, { status: "skipped", expr: res.expr });
            } else {
              activeAtDepth.set(dp + 1, null);
              branchDecisions.set(i, { status: "unknown", expr: res.expr || n.c });
            }
          } else {
            const res = evalRenpyCondition(n.c, env, pVars, seenSet);
            if (!res.ok) {
              prev.unknown = true;
              activeAtDepth.set(dp + 1, null);
              branchDecisions.set(i, { status: "unknown", expr: res.expr, error: res.error });
            } else if (res.result) {
              prev.taken = true;
              activeAtDepth.set(dp + 1, parentState === true ? true : null);
              branchDecisions.set(i, { status: parentState === true ? "matched" : "unknown", expr: res.expr });
            } else {
              activeAtDepth.set(dp + 1, false);
              branchDecisions.set(i, { status: "skipped", expr: res.expr });
            }
          }
        } else if (bw === "else") {
          const prev = depthChain.get(dp) || { taken: false, unknown: true };
          if (parentState === false || prev.taken) {
            activeAtDepth.set(dp + 1, false);
            branchDecisions.set(i, { status: "skipped", reason: prev.taken ? "同组前序分支已命中" : "父级分支未触发" });
          } else if (prev.unknown) {
            activeAtDepth.set(dp + 1, null);
            branchDecisions.set(i, { status: "unknown" });
          } else {
            prev.taken = true;
            activeAtDepth.set(dp + 1, parentState === true ? true : null);
            branchDecisions.set(i, { status: parentState === true ? "matched" : "unknown" });
          }
        }
        continue;
      }

      // Close active deeper chain when stepping back to shallower depth
      for (const k of Array.from(activeAtDepth.keys())) {
        if (k > dp) activeAtDepth.delete(k);
      }
      for (const k of Array.from(depthChain.keys())) {
        if (k >= dp) depthChain.delete(k);
      }

      const hereActive = isParentChainActive(dp);
      if (n.k === "menu_choice" && n.cond) {
        const res = evalRenpyCondition(n.cond, env, pVars, seenSet);
        if (!res.ok) choiceDecisions.set(i, { status: "unknown", expr: n.cond });
        else choiceDecisions.set(i, { status: res.result ? "matched" : "skipped", expr: res.expr });
      } else if (n.k === "var_change" && hereActive === true) {
        applyVarMutation(n, env, pVars, seenSet);
      }
    }

    return {
      branchDecisions,
      choiceDecisions,
      finalStore: env,
    };
  }

  return {
    extractZipEntries,
    unpickle,
    parseSaveFile,
    parsePersistentFile,
    parseRenpySlotIdFromFileName,
    evalRenpyCondition,
    applyVarMutation,
    evaluateEventWithSave,
    isTruthy,
  };
});
