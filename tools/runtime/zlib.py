"""zlib for the Spare Minds compute sandbox.

The WebAssembly build of CPython has no zlib, so this pure-Python module stands in for it:
decompression (zlib, raw deflate and gzip streams), crc32 and adler32, and compression that
writes valid but uncompressed (stored) streams. It is enough for zipfile, gzip and PDF readers.
The launcher hands zip archives to the sandbox already stored, so most data never needs it.
"""
import binascii as _binascii

MAX_WBITS = 15
DEFLATED = 8
DEF_MEM_LEVEL = 8
DEF_BUF_SIZE = 16384
Z_NO_COMPRESSION = 0
Z_BEST_SPEED = 1
Z_BEST_COMPRESSION = 9
Z_DEFAULT_COMPRESSION = -1
Z_DEFAULT_STRATEGY = 0
Z_FILTERED = 1
Z_HUFFMAN_ONLY = 2
Z_RLE = 3
Z_FIXED = 4
Z_NO_FLUSH = 0
Z_PARTIAL_FLUSH = 1
Z_SYNC_FLUSH = 2
Z_FULL_FLUSH = 3
Z_FINISH = 4
Z_BLOCK = 5
Z_TREES = 6
ZLIB_VERSION = '1.3.1-spareminds'
ZLIB_RUNTIME_VERSION = ZLIB_VERSION


class error(Exception):
    pass


class _Incomplete(Exception):
    pass


def crc32(data, value=0):
    return _binascii.crc32(data, value)


def adler32(data, value=1):
    a, b = value & 0xFFFF, (value >> 16) & 0xFFFF
    mv = memoryview(data)
    for i in range(0, len(mv), 5552):
        for x in mv[i:i + 5552]:
            a += x
            b += a
        a %= 65521
        b %= 65521
    return (b << 16) | a


_LBASE = (3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258)
_LEXTRA = (0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0)
_DBASE = (1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577)
_DEXTRA = (0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13)
_CLORDER = (16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15)


def _table(lengths):
    """Lookup table indexed by the next maxbits input bits (LSB first): entry = symbol << 4 | length."""
    maxb = max(lengths) if lengths else 0
    if maxb == 0:
        return [0], 0
    count = [0] * (maxb + 1)
    for n in lengths:
        if n:
            count[n] += 1
    code, nxt = 0, [0] * (maxb + 1)
    for b in range(1, maxb + 1):
        code = (code + count[b - 1]) << 1
        nxt[b] = code
    size = 1 << maxb
    table = [0] * size
    for sym, n in enumerate(lengths):
        if not n:
            continue
        c = nxt[n]
        nxt[n] += 1
        r = 0
        for _ in range(n):
            r = (r << 1) | (c & 1)
            c >>= 1
        entry = (sym << 4) | n
        for i in range(r, size, 1 << n):
            table[i] = entry
    return table, maxb


_FIXED = None


def _fixed():
    global _FIXED
    if _FIXED is None:
        lit = [8] * 144 + [9] * 112 + [7] * 24 + [8] * 8
        _FIXED = (_table(lit), _table([5] * 30))
    return _FIXED


def _inflate(data, pos):
    """Inflate a raw deflate stream starting at data[pos]. Returns (output, position after the stream)."""
    out = bytearray()
    n = len(data)
    buf = cnt = 0
    while True:
        while cnt < 3:
            if pos >= n:
                raise _Incomplete
            buf |= data[pos] << cnt; pos += 1; cnt += 8
        final = buf & 1
        btype = (buf >> 1) & 3
        buf >>= 3; cnt -= 3
        if btype == 0:
            pos -= cnt >> 3
            buf = cnt = 0
            if pos + 4 > n:
                raise _Incomplete
            ln = data[pos] | (data[pos + 1] << 8)
            nln = data[pos + 2] | (data[pos + 3] << 8)
            if ln != (~nln & 0xFFFF):
                raise error('Error -3 while decompressing data: invalid stored block lengths')
            pos += 4
            if pos + ln > n:
                raise _Incomplete
            out += data[pos:pos + ln]
            pos += ln
        elif btype == 3:
            raise error('Error -3 while decompressing data: invalid block type')
        else:
            if btype == 1:
                (ltab, lmax), (dtab, dmax) = _fixed()
            else:
                while cnt < 14:
                    if pos >= n:
                        raise _Incomplete
                    buf |= data[pos] << cnt; pos += 1; cnt += 8
                hlit = (buf & 31) + 257; hdist = ((buf >> 5) & 31) + 1; hclen = ((buf >> 10) & 15) + 4
                buf >>= 14; cnt -= 14
                cl = [0] * 19
                for i in range(hclen):
                    while cnt < 3:
                        if pos >= n:
                            raise _Incomplete
                        buf |= data[pos] << cnt; pos += 1; cnt += 8
                    cl[_CLORDER[i]] = buf & 7
                    buf >>= 3; cnt -= 3
                ctab, cmax = _table(cl)
                cmask = (1 << cmax) - 1
                lens = []
                while len(lens) < hlit + hdist:
                    while cnt < cmax and pos < n:
                        buf |= data[pos] << cnt; pos += 1; cnt += 8
                    e = ctab[buf & cmask]
                    ln = e & 15
                    if not ln:
                        raise error('Error -3 while decompressing data: invalid code lengths set')
                    if ln > cnt:
                        raise _Incomplete
                    buf >>= ln; cnt -= ln
                    sym = e >> 4
                    if sym < 16:
                        lens.append(sym)
                        continue
                    need = (2, 3, 7)[sym - 16]
                    while cnt < need:
                        if pos >= n:
                            raise _Incomplete
                        buf |= data[pos] << cnt; pos += 1; cnt += 8
                    if sym == 16:
                        if not lens:
                            raise error('Error -3 while decompressing data: invalid bit length repeat')
                        lens += [lens[-1]] * (3 + (buf & 3))
                    elif sym == 17:
                        lens += [0] * (3 + (buf & 7))
                    else:
                        lens += [0] * (11 + (buf & 127))
                    buf >>= need; cnt -= need
                (ltab, lmax), (dtab, dmax) = _table(lens[:hlit]), _table(lens[hlit:hlit + hdist])
            lmask = (1 << lmax) - 1
            dmask = (1 << dmax) - 1
            while True:
                while cnt < lmax and pos < n:
                    buf |= data[pos] << cnt; pos += 1; cnt += 8
                e = ltab[buf & lmask]
                ln = e & 15
                if not ln:
                    raise error('Error -3 while decompressing data: invalid literal/length code')
                if ln > cnt:
                    raise _Incomplete
                buf >>= ln; cnt -= ln
                sym = e >> 4
                if sym < 256:
                    out.append(sym)
                    continue
                if sym == 256:
                    break
                sym -= 257
                if sym >= 29:
                    raise error('Error -3 while decompressing data: invalid literal/length code')
                ex = _LEXTRA[sym]
                while cnt < ex + dmax and pos < n:
                    buf |= data[pos] << cnt; pos += 1; cnt += 8
                if cnt < ex:
                    raise _Incomplete
                length = _LBASE[sym] + (buf & ((1 << ex) - 1))
                buf >>= ex; cnt -= ex
                e = dtab[buf & dmask]
                ln = e & 15
                if not ln:
                    raise error('Error -3 while decompressing data: invalid distance code')
                if ln > cnt:
                    raise _Incomplete
                buf >>= ln; cnt -= ln
                ds = e >> 4
                if ds >= 30:
                    raise error('Error -3 while decompressing data: invalid distance code')
                ex = _DEXTRA[ds]
                while cnt < ex:
                    if pos >= n:
                        raise _Incomplete
                    buf |= data[pos] << cnt; pos += 1; cnt += 8
                dist = _DBASE[ds] + (buf & ((1 << ex) - 1))
                buf >>= ex; cnt -= ex
                olen = len(out)
                if dist > olen:
                    raise error('Error -3 while decompressing data: invalid distance too far back')
                start = olen - dist
                if dist >= length:
                    out += out[start:start + length]
                else:
                    chunk = out[start:]
                    out += (chunk * (length // dist + 1))[:length]
        if final:
            return bytes(out), pos - (cnt >> 3)


def _unwrap(data, wbits):
    """Decompress one complete stream. Returns (output, unused trailing bytes)."""
    data = bytes(data)
    if wbits >= 32 or wbits == 0:
        wbits = 31 if data[:2] == b'\x1f\x8b' else 15
    if -15 <= wbits <= -8:
        out, end = _inflate(data, 0)
        return out, data[end:]
    if 8 <= wbits <= 15:
        if len(data) < 2:
            raise _Incomplete
        cmf, flg = data[0], data[1]
        if (cmf & 15) != 8 or ((cmf << 8) | flg) % 31:
            raise error('Error -3 while decompressing data: incorrect header check')
        if flg & 32:
            raise error('Error 2 while decompressing data: a preset dictionary is not supported')
        out, end = _inflate(data, 2)
        if end + 4 > len(data):
            raise _Incomplete
        if int.from_bytes(data[end:end + 4], 'big') != adler32(out):
            raise error('Error -3 while decompressing data: incorrect data check')
        return out, data[end + 4:]
    if 24 <= wbits <= 31:
        if len(data) < 10:
            raise _Incomplete
        if data[:2] != b'\x1f\x8b' or data[2] != 8:
            raise error('Error -3 while decompressing data: incorrect header check')
        flags, p = data[3], 10
        if flags & 4:
            if p + 2 > len(data):
                raise _Incomplete
            p += 2 + (data[p] | (data[p + 1] << 8))
        for bit in (8, 16):
            if flags & bit:
                z = data.find(b'\x00', p)
                if z < 0:
                    raise _Incomplete
                p = z + 1
        if flags & 2:
            p += 2
        out, end = _inflate(data, p)
        if end + 8 > len(data):
            raise _Incomplete
        if int.from_bytes(data[end:end + 4], 'little') != (crc32(out) & 0xFFFFFFFF):
            raise error('Error -3 while decompressing data: incorrect data check')
        return out, data[end + 8:]
    raise ValueError('Invalid initialization option')


def decompress(data, /, wbits=MAX_WBITS, bufsize=DEF_BUF_SIZE):
    try:
        out, _ = _unwrap(data, wbits)
    except _Incomplete:
        raise error('Error -5 while decompressing data: incomplete or truncated stream')
    return out


class _Stream:
    def __init__(self, wbits):
        self._wbits = wbits
        self._in = b''
        self._out = b''
        self.eof = False
        self.unused_data = b''
        self.unconsumed_tail = b''

    def _feed(self, data):
        if self.eof:
            self.unused_data += bytes(data)
            return
        self._in += bytes(data)
        try:
            out, rest = _unwrap(self._in, self._wbits)
        except _Incomplete:
            return
        self._in = b''
        self._out += out
        self.unused_data = rest
        self.eof = True


class _Decompress(_Stream):
    def decompress(self, data, max_length=0):
        self._feed(data)
        out, self._out = self._out, b''
        return out

    def flush(self, length=DEF_BUF_SIZE):
        out, self._out = self._out, b''
        return out

    def copy(self):
        c = _Decompress(self._wbits)
        c.__dict__.update(self.__dict__)
        return c


def decompressobj(wbits=MAX_WBITS, zdict=b''):
    if zdict:
        raise error('a preset dictionary is not supported in this sandbox')
    return _Decompress(wbits)


class _ZlibDecompressor(_Stream):
    """The incremental decompressor gzip uses: honours max_length and reports needs_input."""

    def __init__(self, wbits=MAX_WBITS, zdict=b''):
        super().__init__(wbits)
        self.needs_input = True

    def decompress(self, data, max_length=-1):
        if self.eof and not self._out and data:
            raise EOFError('End of stream already reached')
        self._feed(data)
        if max_length is None or max_length < 0:
            out, self._out = self._out, b''
        else:
            out, self._out = self._out[:max_length], self._out[max_length:]
        self.needs_input = not self.eof and not self._out
        return out


def _stored(data, final=True):
    data = bytes(data)
    parts = []
    for i in range(0, len(data), 65535) or [0]:
        chunk = data[i:i + 65535]
        last = final and i + 65535 >= len(data)
        parts.append(bytes([1 if last else 0]) + len(chunk).to_bytes(2, 'little') + (len(chunk) ^ 0xFFFF).to_bytes(2, 'little') + chunk)
    if not parts:
        parts.append(b'\x01\x00\x00\xff\xff')
    return b''.join(parts)


def _wrap(data, wbits):
    body = _stored(data)
    if -15 <= wbits <= -8:
        return body
    if 8 <= wbits <= 15:
        return b'\x78\x01' + body + adler32(data).to_bytes(4, 'big')
    if 24 <= wbits <= 31:
        return b'\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff' + body + (crc32(data) & 0xFFFFFFFF).to_bytes(4, 'little') + (len(data) & 0xFFFFFFFF).to_bytes(4, 'little')
    raise ValueError('Invalid initialization option')


def compress(data, /, level=Z_DEFAULT_COMPRESSION, wbits=MAX_WBITS):
    return _wrap(data, wbits)


class _Compress:
    def __init__(self, wbits):
        self._wbits = wbits
        self._buf = bytearray()

    def compress(self, data):
        self._buf += data
        return b''

    def flush(self, mode=Z_FINISH):
        if mode == Z_NO_FLUSH:
            return b''
        out = _wrap(self._buf, self._wbits)
        self._buf = bytearray()
        return out

    def copy(self):
        c = _Compress(self._wbits)
        c._buf = bytearray(self._buf)
        return c


def compressobj(level=Z_DEFAULT_COMPRESSION, method=DEFLATED, wbits=MAX_WBITS, memLevel=DEF_MEM_LEVEL, strategy=Z_DEFAULT_STRATEGY, zdict=None):
    return _Compress(wbits)
