"""A QR encoder, because the fallback transport cannot have a dependency.

The primary way a result leaves the phone is a file written to a synced
folder. When there is no shared folder, the fallback is a QR code on the phone
screen that another device's camera reads. That path is worth nothing if it
needs a pip install to work, so this is a complete byte-mode encoder:
Reed-Solomon over GF(256), the standard block interleaving, all eight masks
scored by the specified penalty rules, output as SVG.

Byte mode only. The payload is a JSON handoff bundle, which is neither numeric
nor restricted-alphanumeric, so the other modes would never be selected.
"""

from __future__ import annotations

import json

# --- GF(256) ----------------------------------------------------------------

_EXP = [0] * 512
_LOG = [0] * 256


def _init_tables() -> None:
    value = 1
    for i in range(255):
        _EXP[i] = value
        _LOG[value] = i
        value <<= 1
        if value & 0x100:  # x^8 + x^4 + x^3 + x^2 + 1
            value ^= 0x11D
    for i in range(255, 512):
        _EXP[i] = _EXP[i - 255]


_init_tables()


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _EXP[_LOG[a] + _LOG[b]]


def _generator_poly(degree: int) -> list[int]:
    poly = [1]
    for i in range(degree):
        poly = _poly_mul(poly, [1, _EXP[i]])
    return poly


def _poly_mul(p: list[int], q: list[int]) -> list[int]:
    out = [0] * (len(p) + len(q) - 1)
    for i, a in enumerate(p):
        if a == 0:
            continue
        for j, b in enumerate(q):
            out[i + j] ^= _gf_mul(a, b)
    return out


def _rs_encode(data: list[int], ec_count: int) -> list[int]:
    generator = _generator_poly(ec_count)
    remainder = list(data) + [0] * ec_count
    for i in range(len(data)):
        coefficient = remainder[i]
        if coefficient == 0:
            continue
        for j, g in enumerate(generator):
            remainder[i + j] ^= _gf_mul(g, coefficient)
    return remainder[len(data):]


# --- version tables ---------------------------------------------------------

# Error-correction codewords per block, indexed [version-1] for L, M, Q, H.
_EC_PER_BLOCK = {
    "L": [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28,
          28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    "M": [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
          26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    "Q": [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30,
          28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    "H": [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28,
          30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
}

# Number of RS blocks, indexed [version-1] for L, M, Q, H.
_BLOCKS = {
    "L": [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8,
          8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    "M": [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
          17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    "Q": [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20,
          23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    "H": [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25,
          25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
}

_ALIGNMENT = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
    7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
    11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62], 14: [6, 26, 46, 66],
    15: [6, 26, 48, 70], 16: [6, 26, 50, 74], 17: [6, 30, 54, 78], 18: [6, 30, 56, 82],
    19: [6, 30, 58, 86], 20: [6, 34, 62, 90], 21: [6, 28, 50, 72, 94],
    22: [6, 26, 50, 74, 98], 23: [6, 30, 54, 78, 102], 24: [6, 28, 54, 80, 106],
    25: [6, 32, 58, 84, 110], 26: [6, 30, 58, 86, 114], 27: [6, 34, 62, 90, 118],
    28: [6, 26, 50, 74, 98, 122], 29: [6, 30, 54, 78, 102, 126],
    30: [6, 26, 52, 78, 104, 130], 31: [6, 30, 56, 82, 108, 134],
    32: [6, 34, 60, 86, 112, 138], 33: [6, 30, 58, 86, 114, 142],
    34: [6, 34, 62, 90, 118, 146], 35: [6, 30, 54, 78, 102, 126, 150],
    36: [6, 24, 50, 76, 102, 128, 154], 37: [6, 28, 54, 80, 106, 132, 158],
    38: [6, 32, 58, 84, 110, 136, 162], 39: [6, 26, 54, 82, 110, 138, 166],
    40: [6, 30, 58, 86, 114, 142, 170],
}

_FORMAT_BITS = {"L": 0b01, "M": 0b00, "Q": 0b11, "H": 0b10}


class QrError(ValueError):
    pass


def _total_codewords(version: int) -> int:
    """Total codewords for a version, computed from the module layout.

    Derived rather than tabulated: the same alignment table that positions the
    patterns also determines how many modules they consume, so one table can
    serve both and cannot disagree with itself.
    """
    size = version * 4 + 17
    modules = size * size
    modules -= 3 * 8 * 8                      # three finders with separators
    modules -= 2 * (size - 16)                # timing patterns
    centers = _ALIGNMENT[version]
    if centers:
        count = len(centers) ** 2 - 3         # three coincide with the finders
        # Alignment patterns sitting on row 6 or column 6 overlap the timing
        # pattern by five modules each, and those were already subtracted.
        overlap = 10 * (len(centers) - 2)
        modules -= 25 * count - overlap
    modules -= 31                             # format information (one bit shared)
    if version >= 7:
        modules -= 36                         # version information blocks
    return modules // 8


def _capacity(version: int, ec: str) -> int:
    return _total_codewords(version) - _EC_PER_BLOCK[ec][version - 1] * _BLOCKS[ec][version - 1]


def _choose_version(byte_length: int, ec: str, min_version: int = 1) -> int:
    for version in range(min_version, 41):
        header = 4 + (8 if version < 10 else 16)
        needed = (header + byte_length * 8 + 7) // 8
        if needed <= _capacity(version, ec):
            return version
    raise QrError(f"payload of {byte_length} bytes exceeds QR capacity at EC level {ec}")


# --- encoding ---------------------------------------------------------------

def _encode_data(data: bytes, version: int, ec: str) -> list[int]:
    capacity_bits = _capacity(version, ec) * 8
    bits: list[int] = []

    def push(value: int, length: int) -> None:
        for i in range(length - 1, -1, -1):
            bits.append((value >> i) & 1)

    push(0b0100, 4)                                  # byte mode
    push(len(data), 8 if version < 10 else 16)
    for byte in data:
        push(byte, 8)
    push(0, min(4, capacity_bits - len(bits)))       # terminator
    while len(bits) % 8:
        bits.append(0)

    codewords = [int("".join(str(b) for b in bits[i:i + 8]), 2) for i in range(0, len(bits), 8)]
    pad = [0xEC, 0x11]
    index = 0
    while len(codewords) < capacity_bits // 8:
        codewords.append(pad[index % 2])
        index += 1
    return codewords


def _interleave(codewords: list[int], version: int, ec: str) -> list[int]:
    block_count = _BLOCKS[ec][version - 1]
    ec_count = _EC_PER_BLOCK[ec][version - 1]
    total_data = len(codewords)
    short_length = total_data // block_count
    long_blocks = total_data % block_count

    blocks, ec_blocks, offset = [], [], 0
    for i in range(block_count):
        length = short_length + (1 if i >= block_count - long_blocks else 0)
        block = codewords[offset:offset + length]
        offset += length
        blocks.append(block)
        ec_blocks.append(_rs_encode(block, ec_count))

    out: list[int] = []
    for i in range(max(len(b) for b in blocks)):
        for block in blocks:
            if i < len(block):
                out.append(block[i])
    for i in range(ec_count):
        for block in ec_blocks:
            out.append(block[i])
    return out


# --- matrix -----------------------------------------------------------------

def _new_matrix(size: int):
    return [[None] * size for _ in range(size)]


def _place_function_patterns(matrix, version: int) -> None:
    size = len(matrix)
    for row, col in ((0, 0), (0, size - 7), (size - 7, 0)):
        _finder(matrix, row, col)
    for i in range(8, size - 8):                     # timing
        bit = 1 if i % 2 == 0 else 0
        if matrix[6][i] is None:
            matrix[6][i] = bit
        if matrix[i][6] is None:
            matrix[i][6] = bit
    centers = _ALIGNMENT[version]
    for row in centers:
        for col in centers:
            if (row < 8 and col < 8) or (row < 8 and col > size - 9) or (row > size - 9 and col < 8):
                continue
            _alignment(matrix, row, col)
    matrix[size - 8][8] = 1                          # dark module
    _reserve_format(matrix)
    if version >= 7:
        _place_version_info(matrix, version)


def _finder(matrix, row: int, col: int) -> None:
    size = len(matrix)
    for r in range(-1, 8):
        for c in range(-1, 8):
            rr, cc = row + r, col + c
            if not (0 <= rr < size and 0 <= cc < size):
                continue
            inside = 0 <= r < 7 and 0 <= c < 7
            if not inside:
                matrix[rr][cc] = 0
                continue
            ring = r in (0, 6) or c in (0, 6)
            core = 2 <= r <= 4 and 2 <= c <= 4
            matrix[rr][cc] = 1 if (ring or core) else 0


def _alignment(matrix, row: int, col: int) -> None:
    for r in range(-2, 3):
        for c in range(-2, 3):
            matrix[row + r][col + c] = 1 if max(abs(r), abs(c)) != 1 else 0


def _reserve_format(matrix) -> None:
    size = len(matrix)
    for i in range(9):
        if matrix[8][i] is None:
            matrix[8][i] = 0
        if matrix[i][8] is None:
            matrix[i][8] = 0
    for i in range(8):
        if matrix[8][size - 1 - i] is None:
            matrix[8][size - 1 - i] = 0
        if matrix[size - 1 - i][8] is None:
            matrix[size - 1 - i][8] = 0


def _place_version_info(matrix, version: int) -> None:
    size = len(matrix)
    # 18-bit version information: 6 data bits with a (18,6) Golay remainder.
    remainder = version << 12
    while remainder.bit_length() - 1 >= 12:
        remainder ^= 0x1F25 << (remainder.bit_length() - 13)
    bits = (version << 12) | remainder
    for i in range(18):
        bit = (bits >> i) & 1
        row, col = i // 3, size - 11 + i % 3
        matrix[row][col] = bit
        matrix[col][row] = bit


def _place_data(matrix, codewords: list[int], version: int) -> list[tuple[int, int]]:
    size = len(matrix)
    bits = [(byte >> i) & 1 for byte in codewords for i in range(7, -1, -1)]
    positions: list[tuple[int, int]] = []
    index = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for row in rows:
            for offset in (0, 1):
                c = col - offset
                if matrix[row][c] is not None:
                    continue
                matrix[row][c] = bits[index] if index < len(bits) else 0
                positions.append((row, c))
                index += 1
        upward = not upward
        col -= 2
    return positions


_MASKS = [
    lambda r, c: (r + c) % 2 == 0,
    lambda r, c: r % 2 == 0,
    lambda r, c: c % 3 == 0,
    lambda r, c: (r + c) % 3 == 0,
    lambda r, c: (r // 2 + c // 3) % 2 == 0,
    lambda r, c: (r * c) % 2 + (r * c) % 3 == 0,
    lambda r, c: ((r * c) % 2 + (r * c) % 3) % 2 == 0,
    lambda r, c: ((r + c) % 2 + (r * c) % 3) % 2 == 0,
]


def _apply_mask(matrix, positions, mask: int):
    masked = [row[:] for row in matrix]
    rule = _MASKS[mask]
    for row, col in positions:
        if rule(row, col):
            masked[row][col] ^= 1
    return masked


def _place_format(matrix, ec: str, mask: int) -> None:
    size = len(matrix)
    data = (_FORMAT_BITS[ec] << 3) | mask
    remainder = data << 10
    while remainder.bit_length() - 1 >= 10:
        remainder ^= 0x537 << (remainder.bit_length() - 11)
    bits = ((data << 10) | remainder) ^ 0x5412
    for i in range(15):
        bit = (bits >> i) & 1
        if i < 6:
            matrix[i][8] = bit
        elif i == 6:
            matrix[7][8] = bit
        elif i == 7:
            matrix[8][8] = bit
        elif i == 8:
            matrix[8][7] = bit
        else:
            matrix[8][14 - i] = bit
    for i in range(15):
        bit = (bits >> i) & 1
        if i < 8:
            matrix[8][size - 1 - i] = bit
        else:
            matrix[size - 15 + i][8] = bit
    matrix[size - 8][8] = 1


def _penalty(matrix) -> int:
    size = len(matrix)
    score = 0
    # Rule 1: runs of five or more identical modules in a row or column.
    for line in list(matrix) + [list(col) for col in zip(*matrix)]:
        run, previous = 1, line[0]
        for value in line[1:]:
            if value == previous:
                run += 1
            else:
                if run >= 5:
                    score += 3 + (run - 5)
                run, previous = 1, value
        if run >= 5:
            score += 3 + (run - 5)
    # Rule 2: 2x2 blocks of one colour.
    for r in range(size - 1):
        for c in range(size - 1):
            if matrix[r][c] == matrix[r][c + 1] == matrix[r + 1][c] == matrix[r + 1][c + 1]:
                score += 3
    # Rule 3: finder-like 1:1:3:1:1 sequences with four light modules beside them.
    target_a = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
    target_b = list(reversed(target_a))
    for line in list(matrix) + [list(col) for col in zip(*matrix)]:
        for i in range(size - 10):
            window = line[i:i + 11]
            if window == target_a or window == target_b:
                score += 40
    # Rule 4: deviation from an even balance of dark and light.
    dark = sum(sum(row) for row in matrix)
    percent = dark * 100 // (size * size)
    score += 10 * (min(abs(percent - 50) // 5, 10))
    return score


def encode(payload: str | bytes, ec: str = "M", min_version: int = 1) -> list[list[int]]:
    """Encode a payload and return the final matrix as rows of 0/1."""
    if ec not in _EC_PER_BLOCK:
        raise QrError(f"unknown EC level {ec!r}")
    data = payload.encode("utf-8") if isinstance(payload, str) else payload
    version = _choose_version(len(data), ec, min_version)
    codewords = _interleave(_encode_data(data, version, ec), version, ec)

    size = version * 4 + 17
    base = _new_matrix(size)
    _place_function_patterns(base, version)
    positions = _place_data(base, codewords, version)

    best, best_score = None, None
    for mask in range(8):
        candidate = _apply_mask(base, positions, mask)
        _place_format(candidate, ec, mask)
        score = _penalty(candidate)
        if best_score is None or score < best_score:
            best, best_score = candidate, score
    return best


def to_svg(matrix, module: int = 4, quiet: int = 4, dark: str = "#0B0E11", light: str = "#FFFFFF") -> str:
    """Render a matrix as a standalone SVG string.

    Quiet zone is not optional — a QR flush against a dark UI is unreadable,
    and this one gets photographed off a phone screen by a laptop webcam.
    """
    size = len(matrix)
    dimension = (size + quiet * 2) * module
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{dimension}" height="{dimension}" '
        f'viewBox="0 0 {dimension} {dimension}" shape-rendering="crispEdges" role="img" '
        f'aria-label="NETRA handoff QR code">',
        f'<rect width="{dimension}" height="{dimension}" fill="{light}"/>',
        f'<g fill="{dark}">',
    ]
    for r, row in enumerate(matrix):
        c = 0
        while c < size:
            if row[c]:
                start = c
                while c < size and row[c]:
                    c += 1
                x = (start + quiet) * module
                y = (r + quiet) * module
                parts.append(f'<rect x="{x}" y="{y}" width="{(c - start) * module}" height="{module}"/>')
            else:
                c += 1
    parts.append("</g></svg>")
    return "".join(parts)


def encode_json_svg(obj, ec: str = "M", module: int = 4) -> tuple[str, dict]:
    """Encode a JSON-serialisable object and return (svg, metadata)."""
    payload = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    data = payload.encode("utf-8")
    version = _choose_version(len(data), ec)
    matrix = encode(data, ec)
    return to_svg(matrix, module=module), {
        "bytes": len(data),
        "version": version,
        "ec_level": ec,
        "modules": len(matrix),
        "capacity_bytes": _capacity(version, ec) - (2 if version < 10 else 3),
    }
