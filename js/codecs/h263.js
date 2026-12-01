/* ============================================================================
 * MediaAnalyzer — codecs/h263.js
 *
 * ITU-T H.263 video ("H.263 baseline", H.263v1 — the codec used inside
 * Sorenson Spark / 3GPP .3gp / ASF "H263" streams).
 *
 * Unlike MPEG-2/4 there is no 00 00 01 prefix: every unit starts with a
 * 22-bit start code, 16 zero bits followed by six code bits. The next two
 * bits already belong to the following field (TR for a picture, GSBI/GFID
 * for a GOB), so on disk:
 *   00 00 80..83  PSC (picture, 22-bit code 0x20)
 *   00 00 84..ef  GOB #1..#27 (22-bit code 0x21 .. 0x3b, third byte >> 2)
 *
 * A GOB start code is 17 bits (GBSC) and the 5-bit GN follows immediately,
 * so the 22-bit value 0x20 + gn is exactly GBSC + GN — the group number is
 * read from the start code, then GSBI/GFID/GQUANT follow.
 *
 * Baseline picture header (MSB first, ITU-T H.263 §5.1):
 *   PSC(22) TR(8)
 *   PTYPE: marker(1)=1 zero(1)=0 split(1) camera(1) freeze(1) source_format(3)
 *          [if source_format != 7: picture_coding_type(1) UMV(1) SAC(1)
 *           AP(1) PB(1)]
 *   PQUANT(5) CPM(1) [PSBI(2)] [if PB: TRB(3) DBQUANT(2)] PEI/PSUPP…
 *
 * source_format 7 selects the H.263+ PLUSPTYPE: UFEP, OPPTYPE (only when
 * UFEP == 001) and MPPTYPE, followed by the optional CPFMT/EPAR/CPCFC/ETR/
 * SSS/UUI/RPSMF/TRP/RPRP fields described in §5.1.4–5.1.18. In that case CPM
 * and PSBI move forward, immediately after PLUSPTYPE, and PQUANT follows the
 * optional fields.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});

  /** source_format codes in baseline PTYPE bits 6-8 (H.263 Table 1). */
  var SRC_FORMATS = {
    0: ['forbidden', null, null],
    1: ['sub-QCIF', 128, 96],
    2: ['QCIF', 176, 144],
    3: ['CIF', 352, 288],
    4: ['4CIF', 704, 576],
    5: ['16CIF', 1408, 1152],
    6: ['reserved', null, null],
    7: ['extended PTYPE (PLUSPTYPE)', null, null]
  };

  /** source_format codes in OPPTYPE bits 1-3 (§5.1.4.2). */
  var OPPTYPE_FORMATS = {
    0: ['reserved', null, null],
    1: ['sub-QCIF', 128, 96],
    2: ['QCIF', 176, 144],
    3: ['CIF', 352, 288],
    4: ['4CIF', 704, 576],
    5: ['16CIF', 1408, 1152],
    6: ['custom source format (CPFMT)', null, null],
    7: ['reserved', null, null]
  };

  /** CPFMT pixel_aspect_ratio codes (H.263 Table 5). */
  var ASPECT_RATIOS = {
    0: 'forbidden', 1: '1:1', 2: '12:11 (CIF, 4:3)', 3: '10:11 (4CIF)',
    4: '16:11 (16:9)', 5: '40:33', 15: 'extended PAR (PARW/PARH follow)'
  };
  for (var ar = 6; ar <= 14; ar++) ASPECT_RATIOS[ar] = 'reserved';

  /** PTYPE bit 9 (baseline). */
  var PICTURE_TYPES = ['I', 'P'];

  /** MPPTYPE picture type code (§5.1.4.3). */
  var PLUS_PICTURE_TYPES = ['I', 'P', 'PB', 'B', 'EI', 'EP', 'reserved', 'reserved'];

  /** DBQUANT -> BQUANT relation (Table 6). */
  var DBQUANT_NOTES = ['(5 × QUANT)/4', '(6 × QUANT)/4', '(7 × QUANT)/4', '(8 × QUANT)/4'];

  /* --------------------------------------------------------- unit scanner */

  /**
   * Scan H.263 22-bit start codes: 16 zero bits then six code bits.
   *
   * The third byte carries the six code bits in its MSBs plus TWO payload
   * bits (high bits of TR for a picture, GOB data otherwise) — so on disk
   * PSC 0x20 appears as 0x80..0x83 and GOB #n (0x20+n) as (0x20+n)<<2
   * set: GOB1 = 0x84..0x87 … GOB27 = 0xec..0xef. The code is `b >> 2`,
   * never `b & 0x3f` (that folds TR bits into the code).
   * Returns [{ off, code }] with code the 22-bit value (0x20 = picture).
   */
  function scanUnits(bytes, limit) {
    var units = [];
    var cap = limit || 64;
    for (var i = 0; i + 2 < bytes.length && units.length < cap; i++) {
      if (bytes[i] !== 0x00 || bytes[i + 1] !== 0x00) continue;
      var b = bytes[i + 2];
      var code = b >> 2;
      if (code < 0x20 || code > 0x3b) continue;
      units.push({ off: i, code: code });
      // Skip past the candidate so nested look-alikes are not re-reported.
      i += 2;
    }
    return units;
  }

  /** Read `n` bits at an absolute bit offset without consuming the reader. */
  function peekBits(bytes, off, bitStart, n) {
    var v = 0;
    for (var i = 0; i < n; i++) {
      var b = bitStart + i;
      var byte = bytes[off + (b >> 3)] || 0;
      v = (v << 1) | ((byte >> (7 - (b & 7))) & 1);
    }
    return v;
  }

  /* ------------------------------------------------------- picture header */

  /**
   * Decode the picture header at a PSC unit. Returns { rows, info } or null
   * when the bits do not validate as a picture header (used to reject random
   * 00 00 8x triples inside coded data).
   */
  function readPictureHeader(bytes, off, base, ctx) {
    ctx = ctx || {};
    var sr = new MA.SyntaxReader(bytes, { base: base, offset: off, epb: false });
    if (sr.bitsLeft() < 38) return null;   // PSC + TR + PTYPE bits 1-8

    sr.group('picture_header( )');
    sr.depth++;

    var psc = sr.u('picture_start_code (PSC)', 22);
    sr.note('0x' + MA.pad(psc.toString(16), 6));
    if (psc !== 0x20) return null;

    var tr = sr.u('temporal_reference (TR)', 8);
    sr.note('frame ' + tr + ' (mod 256)');

    // Bits 1-8 of PTYPE. The function parameter is peeked so the group row
    // can show it before the fields are consumed.
    var fmtPeek = peekBits(bytes, off, 35, 3);
    sr.group('ptype( source_format = ' + fmtPeek + ' )');
    sr.depth++;

    var marker = sr.u('marker_bit', 1);
    sr.note('always 1 (start code emulation prevention)');
    if (marker !== 1) return null;
    var ver = sr.u('zero_bit (version id)', 1);
    sr.note('always 0 (distinguishes from H.261)');
    if (ver !== 0) return null;

    var split = sr.u('split_screen_indicator', 1);
    sr.note(split ? 'upper/lower halves side by side' : 'off');
    var camera = sr.u('document_camera_indicator', 1);
    sr.note(camera ? 'document camera' : 'off');
    var freeze = sr.u('full_picture_freeze_release', 1);
    sr.note(freeze ? 'freeze released' : 'off');

    var format = sr.u('source_format', 3);
    var fmtInfo = SRC_FORMATS[format] || ['reserved', null, null];
    sr.note(format + ' — ' + fmtInfo[0] + (fmtInfo[1] ? ' ' + fmtInfo[1] + '×' + fmtInfo[2] : ''));

    var info = { tr: tr, format: format, width: fmtInfo[1], height: fmtInfo[2],
                 type: null, quant: null, cpm: 0, pb: 0 };

    // PTYPE bits 9-13 only exist when bits 6-8 are not "111".
    if (format !== 7) {
      sr.cond('source_format != 7');
      var baseType = readBaselinePTypeFields(sr, info);
      info.pb = baseType.pb;
      sr.endBlock();
    }
    sr.endBlock();  // ptype

    var complete = true;
    if (format === 7) {
      sr.cond('source_format == 7 (extended PTYPE / H.263+)');
      complete = readPlusPType(sr, info, ctx, peekBits(bytes, off, 38, 3));
      sr.endBlock();
    } else {
      readQuantAndBaselineTail(sr, info);
    }

    if (complete && sr.bitsLeft() >= 1) {
      // PEI / PSUPP: 1-bit flag, then 8 bits of data and another PEI, …
      var pei = sr.u('pei (spare data present)', 1);
      sr.note(pei ? 'PSUPP follows' : 'none');
      var guard = 0;
      while (pei === 1 && guard++ < 8 && sr.bitsLeft() >= 9) {
        sr.cond('pei == 1');
        sr.u('psupp (supplemental enhancement information)', 8);
        pei = sr.u('pei', 1);
        sr.note(pei ? 'PSUPP follows' : 'end of spare data');
        sr.endBlock();
      }
    }

    sr.endBlock();  // picture_header
    return { rows: sr.rows, info: info };
  }

  /** Baseline PTYPE tail shared by formats 0..6 (bits 9-13). */
  function readBaselinePTypeFields(sr, info) {
    var typeBit = sr.u('picture_coding_type', 1);
    var type = PICTURE_TYPES[typeBit] || '?';
    info.type = type;
    sr.note(type + ' frame (0=I, 1=P)');

    sr.u('unrestricted_motion_vector_mode (Annex D)', 1);
    sr.u('syntax_based_arithmetic_coding (Annex E)', 1);
    var ap = sr.u('advanced_prediction_mode (Annex F)', 1);
    var pb = sr.u('pb_frames_mode (Annex G)', 1);
    if (pb) sr.note('PB-frame (TRB/DBQUANT follow PQUANT)');
    return { ap: ap, pb: pb };
  }

  /** PQUANT, CPM/PSBI and the baseline PB-frame fields (Figure 7). */
  function readQuantAndBaselineTail(sr, info) {
    var quant = sr.u('quantizer (PQUANT)', 5);
    info.quant = quant;
    sr.note(quant === 0 ? 'forbidden' : 'QP ' + quant);

    var cpm = sr.u('continuous_presence_multipoint (CPM)', 1);
    info.cpm = cpm;
    if (cpm === 1) {
      sr.cond('cpm == 1');
      sr.u('psbi (picture sub-bitstream indicator)', 2);
      sr.endBlock();
    }
    if (info.pb) {
      sr.cond('pb_frames_mode == 1');
      sr.u('temporal_reference_for_b_frames (TRB)', 3);
      sr.note('non-transmitted pictures + 1 (3 bits at CIF clock)');
      var dbq = sr.u('dbquant', 2);
      sr.note(DBQUANT_NOTES[dbq] || '');
      sr.endBlock();
    }
  }

  /**
   * H.263+ (Annex I) PLUSPTYPE plus the optional fields that follow it
   * (Figures 8, §5.1.4–5.1.18). Returns false when an unknown variable-length
   * field (BCM or RPRP) was reached and the rest of the header cannot be
   * located reliably.
   */
  function readPlusPType(sr, info, ctx, ufepPeek) {
    sr.group('plustype( ufep = ' + ufepPeek + ' )');
    sr.depth++;

    var ufep = sr.u('ufep (update full extended PTYPE)', 3);
    sr.note(ufep === 1 ? '001 — all extended fields present'
                       : (ufep === 0 ? '000 — only MPPTYPE present' : 'reserved'));

    var umv = 0, sac = 0, ap = 0, aic = 0, df = 0, ss = 0, rps = 0, isd = 0;
    var aiv = 0, mq = 0, customPcf = 0, customSourceFormat = false;

    if (ufep === 1) {
      sr.cond('ufep == 1');
      sr.group('opptype( )');
      sr.depth++;

      var fmt = sr.u('source_format (OPPTYPE)', 3);
      var f = OPPTYPE_FORMATS[fmt] || ['reserved', null, null];
      sr.note(fmt + ' — ' + f[0] + (f[1] ? ' ' + f[1] + '×' + f[2] : ''));
      info.format = fmt;
      info.width = f[1];
      info.height = f[2];
      customSourceFormat = (fmt === 6);

      customPcf = sr.u('custom_picture_clock_frequency (custom PCF)', 1);
      umv = sr.u('unrestricted_motion_vector_mode (Annex D)', 1);
      sac = sr.u('syntax_based_arithmetic_coding (Annex E)', 1);
      ap = sr.u('advanced_prediction_mode (Annex F)', 1);
      aic = sr.u('advanced_intra_coding (Annex I)', 1);
      df = sr.u('deblocking_filter_mode (Annex J)', 1);
      ss = sr.u('slice_structured_mode (Annex K)', 1);
      rps = sr.u('reference_picture_selection (Annex N)', 1);
      isd = sr.u('independent_segment_decoding (Annex R)', 1);
      aiv = sr.u('alternate_inter_VLC (Annex S)', 1);
      mq = sr.u('modified_quantization_mode (Annex T)', 1);
      sr.u('marker_bit', 1);
      sr.note('always 1 (start code emulation prevention)');
      sr.u('reserved (3 bits, always 0)', 3);

      sr.endBlock();  // opptype
      ctx.customPcf = !!customPcf;
      ctx.rps = !!rps;
      sr.endBlock();  // if ufep == 1
    }

    sr.group('mpptype( )');
    sr.depth++;

    var typeCode = sr.u('picture_type_code (MPPTYPE)', 3);
    var type = PLUS_PICTURE_TYPES[typeCode] || '?';
    info.type = type;
    sr.note(type === 'PB' ? 'Improved PB-frame (Annex M)' : type + ' frame');

    var rpr = sr.u('reference_picture_resampling_mode (Annex P)', 1);
    var rru = sr.u('reduced_resolution_update_mode (Annex Q)', 1);
    var rtype = sr.u('rounding_type', 1);
    sr.note(rtype ? 'round to nearest' : 'round to even');
    sr.u('reserved (2 bits, always 0)', 2);
    sr.u('marker_bit', 1);
    sr.note('always 1 (start code emulation prevention)');

    sr.endBlock();  // mpptype
    sr.endBlock();  // plustype

    // ---- optional fields after PLUSPTYPE (Figure 8), before PQUANT ----
    var cpm = sr.u('continuous_presence_multipoint (CPM)', 1);
    info.cpm = cpm;
    if (cpm === 1) {
      sr.cond('cpm == 1');
      sr.u('psbi (picture sub-bitstream indicator)', 2);
      sr.endBlock();
    }

    if (customSourceFormat) {
      sr.cond('source_format == 6 (custom source format)');
      readCpfmt(sr, info);
      sr.endBlock();
    }
    if (customPcf) {
      sr.cond('custom_pcf == 1');
      readCpcfc(sr);
      sr.endBlock();
    }

    var pcfActive = ufep === 1 ? !!customPcf : !!(ctx && ctx.customPcf);
    if (pcfActive) {
      sr.cond('custom picture clock frequency in use');
      sr.u('etr (2 MSBs of the 10-bit TR)', 2);
      sr.endBlock();
    }

    if (ufep === 1 && ss) {
      sr.cond('slice_structured_mode == 1');
      readSss(sr);
      sr.endBlock();
    }
    if (ufep === 1 && umv) {
      sr.cond('unrestricted_motion_vector_mode == 1');
      readUui(sr);
      sr.endBlock();
    }

    // ELNUM is only present in a scalable layer. EI/EP/B pictures cannot
    // occur outside Annex O, so their presence is the only in-band hint.
    if (type === 'B' || type === 'EI' || type === 'EP') {
      sr.cond('temporal/SNR/spatial scalability in use');
      sr.u('elnum (enhancement layer number)', 4);
      if (ufep === 1) sr.u('rlnum (reference layer number)', 4);
      sr.endBlock();
    }

    if (ufep === 1 && rps) {
      sr.cond('reference_picture_selection == 1 (ufep == 1)');
      readRpsmf(sr);
      sr.endBlock();
    }

    var rpsActive = ufep === 1 ? !!rps : !!(ctx && ctx.rps);
    if (rpsActive) {
      sr.cond('reference_picture_selection');
      var trpi = sr.u('trpi (TRP present)', 1);
      sr.note(trpi ? 'TRP follows BCI/BCM' : 'TRP absent');
      var bci = sr.u('bci (first bit)', 1);
      if (bci === 1) {
        sr.cond('bci == 1 (BCM follows)');
        readBcm(sr);
        sr.endBlock();
        sr.endBlock();
        return false;   // BCM has no fixed length: stop here
      }
      sr.u('bci (second bit, "01" = end)', 1);
      if (trpi === 1) {
        sr.cond('trpi == 1');
        sr.u('trp (temporal reference for prediction)', 10);
        sr.endBlock();
      }
      sr.endBlock();
    }

    if (rpr) {
      sr.cond('reference_picture_resampling_mode == 1');
      pushNoteRow(sr, 'rprp (Annex P parameters)', 'variable', 'not decoded');
      sr.endBlock();
      return false;     // cannot locate PQUANT after RPRP
    }

    var quant = sr.u('quantizer (PQUANT)', 5);
    info.quant = quant;
    sr.note(quant === 0 ? 'forbidden' : 'QP ' + quant);

    if (type === 'PB') {
      sr.cond('picture_type_code == "010" (Improved PB-frame)');
      sr.u('temporal_reference_for_b_frames (TRB)', pcfActive ? 5 : 3);
      sr.note(pcfActive ? 'non-transmitted pictures + 1 (5 bits, custom PCF)'
                        : 'non-transmitted pictures + 1 (3 bits)');
      var dbq = sr.u('dbquant', 2);
      sr.note(DBQUANT_NOTES[dbq] || '');
      sr.endBlock();
    }

    return true;
  }

  /** Custom Picture Format block (H.263 §5.1.5, 23 bits + EPAR). */
  function readCpfmt(sr, info) {
    sr.group('cpfmt( )');
    sr.depth++;
    var par = sr.u('pixel_aspect_ratio (PAR code)', 4);
    sr.note(ASPECT_RATIOS[par] || 'reserved');
    var wcode = sr.u('picture_width_indication (PWI)', 9);
    sr.u('marker_bit', 1);
    sr.note('always 1 (start code emulation prevention)');
    var hcode = sr.u('picture_height_indication (PHI)', 9);
    var width = (wcode + 1) * 4;
    var height = hcode * 4;
    info.width = width;
    info.height = height;
    sr.note(width + ' × ' + height);
    if (par === 15) {
      sr.cond('pixel_aspect_ratio == 15 (extended PAR)');
      sr.u('par_width', 8);
      sr.note('0 forbidden');
      sr.u('par_height', 8);
      sr.note('0 forbidden');
      sr.endBlock();
    }
    sr.endBlock();
  }

  /** CPCFC — custom picture clock frequency code (§5.1.7). */
  function readCpcfc(sr) {
    var conv = sr.u('clock_conversion_code', 1);
    var div = sr.u('clock_divisor', 7);
    var factor = conv ? 1001 : 1000;
    var hz = div ? 1800000 / (div * factor) : null;
    sr.note(div ? (hz.toFixed(3) + ' Hz (×' + factor + ')') : '0 forbidden');
  }

  /** SSS — slice structured submode bits (§5.1.10). */
  function readSss(sr) {
    var rect = sr.u('rectangular_slices', 1);
    sr.note(rect ? 'rectangular slices' : 'free-running slices');
    var arb = sr.u('arbitrary_slice_ordering', 1);
    sr.note(arb ? 'arbitrary order' : 'sequential order');
  }

  /** UUI — unlimited unrestricted motion vectors indicator (§5.1.9). */
  function readUui(sr) {
    var b1 = sr.u('uui (first bit)', 1);
    if (b1 === 1) {
      sr.note('range limited (Tables D.1/D.2)');
    } else {
      sr.u('uui (second bit = 1)', 1);
      sr.note('range not limited except by picture size');
    }
  }

  /** RPSMF — reference picture selection mode flags (§5.1.13). */
  function readRpsmf(sr) {
    var v = sr.u('rpsmf (3 bits)', 3);
    sr.note({ 4: 'neither ACK nor NACK needed', 5: 'ACK needed',
              6: 'NACK needed', 7: 'both ACK and NACK needed' }[v] || 'reserved');
  }

  /** BCM — back-channel message, Annex N.4.2 (best effort). */
  function readBcm(sr) {
    sr.group('bcm( )');
    sr.depth++;
    var bt = sr.u('bt (2 bits)', 2);
    sr.note(bt === 3 ? 'ACK' : bt === 2 ? 'NACK' : 'reserved');
    sr.u('urf (unreliable flag)', 1);
    sr.u('tr (10 bits)', 10);
    var elnumi = sr.u('elnumi (1 bit)', 1);
    if (elnumi === 1) {
      sr.cond('elnumi == 1');
      sr.u('elnum (4 bits)', 4);
      sr.endBlock();
    }
    var bcpm = sr.u('bcpm (1 bit)', 1);
    if (bcpm === 1) {
      sr.cond('bcpm == 1');
      sr.u('bsbi (2 bits)', 2);
      sr.endBlock();
    }
    pushNoteRow(sr, 'gn/mba (variable length)', '—', 'Annex N.4.2.9, not decoded');
    sr.endBlock();
  }

  /** Append an informational row at the current depth. */
  function pushNoteRow(sr, name, value, note) {
    sr.rows.push({
      name: name, syntax: '', bits: '', value: value, note: note,
      offset: sr.base + Math.floor(sr.bitPos() / 8), depth: sr.depth
    });
  }

  /* ------------------------------------------------------------ GOB layer */

  /**
   * GOB header (Figure 9): the 17-bit GBSC and 5-bit GN are already part of
   * the 22-bit start code, so only GSBI (when CPM = 1), GFID and GQUANT
   * remain.
   */
  function readGobHeader(unit, bytes, off, base, ctx) {
    var gn = unit.code - 0x20;
    var sr = new MA.SyntaxReader(bytes, { base: base, offset: off, epb: false });
    sr.group('gob_header( group_number = ' + gn + ' )');
    sr.depth++;
    var gbsc = sr.u('group_start_code (GBSC)', 17);
    sr.note(gbsc === 1 ? '0x00001' : 'invalid');
    var gnField = sr.u('group_number (GN)', 5);
    sr.note('GOB #' + gnField);

    if (ctx && ctx.cpm) {
      sr.cond('cpm == 1');
      sr.u('gsbi (gob sub-bitstream indicator)', 2);
      sr.endBlock();
    }
    sr.u('gfid (gob frame id)', 2);
    var gq = sr.u('gquant', 5);
    sr.note(gq === 0 ? 'forbidden' : 'QP ' + gq);
    sr.endBlock();
    return [MA.synSection('group_of_block #' + gn, 'GQUANT ' + gq, sr.rows)];
  }

  /* ------------------------------------------------------------- assembly */

  /**
   * Syntax tables for one H.263 access unit (ASF sample, FLV Sorenson payloads
   * differ and are handled by flv.js itself).
   */
  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var base = spec.base || 0;
    var ctx = spec.ctx || (spec.ctx = { cpm: 0 });
    var tables = [];

    var units = scanUnits(payload, 16);
    var shownPicture = false;

    for (var i = 0; i < units.length; i++) {
      var u = units[i];
      var ubase = base + u.off;
      try {
        if (u.code === 0x20) {
          var pic = readPictureHeader(payload, u.off, ubase, ctx);
          if (!pic) continue;                       // look-alike inside coded data
          ctx.picture = pic.info;
          ctx.cpm = pic.info.cpm ? 1 : 0;
          if (!shownPicture) {
            var info = pic.info;
            var sub = '';
            if (info.width) sub = info.width + ' × ' + info.height;
            tables.push(MA.synSection('picture_header',
              (info.type || '?') + ' frame' + (sub ? ', ' + sub : ''), pic.rows));
            shownPicture = true;
          } else {
            tables.push(MA.synSection('picture_header (later picture)',
              (pic.info.type || '?') + ' frame', pic.rows));
          }
        } else if (u.code >= 0x21 && u.code <= 0x3b) {
          tables.push.apply(tables, readGobHeader(u, payload, u.off, ubase, ctx));
        }
      } catch (e) {
        tables.push(MA.synSection('unit @ ' + MA.hex(ubase, 8), 'parse error', [{
          name: 'error', syntax: '', bits: '', value: String(e && e.message || e),
          note: '', offset: ubase, depth: 0
        }]));
      }
    }

    if (!tables.length) {
      tables.push(MA.synSection('sample', 'No H.263 picture start code was found.', [{
        name: 'payload', syntax: '', bits: '', value: payload.length + ' bytes',
        note: '', offset: base, depth: 0
      }]));
    }
    return tables;
  }

  /**
   * Decode the first valid picture header in `bytes` for containers that
   * need the frame type / geometry without rendering tables.
   * @returns {{type:string, width:?number, height:?number, tr:number,
   *            quant:number, format:number}|null}
   */
  function probePicture(bytes) {
    var units = scanUnits(bytes, 8);
    for (var i = 0; i < units.length; i++) {
      if (units[i].code !== 0x20) continue;
      try {
        var pic = readPictureHeader(bytes, units[i].off, units[i].off, {});
        if (pic) return pic.info;
      } catch (e) { /* skip look-alike */ }
    }
    return null;
  }

  /** Keyframe/type probe: 'I' | 'P' | 'B' | 'PB' | 'EI' | 'EP' | null. */
  function firstPictureType(bytes) {
    var info = probePicture(bytes);
    return info ? info.type : null;
  }

  MA.registerCodec('h263', {
    id: 'h263',
    name: 'ITU-T H.263',
    SRC_FORMATS: SRC_FORMATS,
    probePicture: probePicture,
    firstPictureType: firstPictureType,
    buildSampleSyntax: buildSampleSyntax
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
