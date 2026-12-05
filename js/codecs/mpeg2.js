/* ============================================================================
 * MediaAnalyzer — codecs/mpeg2.js
 *
 * MPEG-2 Video (ISO/IEC 13818-2, also covers MPEG-1 Video / 11172-2 — its
 * sequence, GOP and picture headers share the same layout; the extension
 * units simply never occur).
 *
 * The elementary stream is a sequence of start-code units
 * (0x000001 + one suffix byte), the same Annex-B style framing H.264 later
 * reused, so MA.annexBUnits() finds the units. Unlike H.264 there is no
 * emulation-prevention byte in MPEG-2, so units are read verbatim.
 *
 * Decoded per unit:
 *   picture_start (0x00)      temporal_reference, picture_coding_type, …
 *   slice        (0x01–0xAF)  slice header down to the first macroblock
 *   user_data    (0xB2)       reported with its size (usually an encoder tag)
 *   sequence_header (0xB3)    dimensions, aspect, frame rate, bit rate, VBV
 *   extension_start (0xB5)    sequence / display / quant-matrix / copyright /
 *                             scalable extensions (Table 6-2 identifiers)
 *   sequence_end (0xB7)
 *   group_start  (0xB8)       GOP time code, closed_gop, broken_link
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var SR = MA.SyntaxReader;

  var UNIT_NAMES = {
    0x00: 'picture_start', 0xB2: 'user_data', 0xB3: 'sequence_header',
    0xB4: 'sequence_error', 0xB5: 'extension_start', 0xB7: 'sequence_end',
    0xB8: 'group_start'
  };

  var PICTURE_TYPES = ['forbidden', 'I', 'P', 'B', 'D', 'reserved', 'reserved', 'reserved'];

  var ASPECT_RATIOS = ['forbidden', '1:1 (square samples)', '4:3', '16:9', '2.21:1',
                       'reserved', 'reserved', 'reserved', 'reserved', 'reserved',
                       'reserved', 'reserved', 'reserved', 'reserved', 'reserved', 'reserved'];

  /** frame_rate_code -> frames per second. */
  var FRAME_RATES = [0, 24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60,
                     0, 0, 0, 0, 0, 0, 0];

  var CHROMA_FORMATS = ['reserved', '4:2:0', '4:2:2', '4:4:4'];

  var VIDEO_FORMATS = ['component', 'PAL', 'NTSC', 'SECAM', 'MAC', 'unspecified',
                       'reserved', 'reserved'];

  /** ISO/IEC 13818-2 Table 6-2 — extension_start_code_identifier. */
  var EXT_NAMES = {
    0: 'reserved (extension id 0)',
    1: 'sequence_extension',
    2: 'sequence_display_extension',
    3: 'quant_matrix_extension',
    4: 'copyright_extension',
    5: 'sequence_scalable_extension',
    6: 'reserved',
    7: 'picture_display_extension',
    8: 'picture_coding_extension',
    9: 'picture_spatial_scalable_extension',
    10: 'picture_temporal_scalable_extension',
    11: 'camera_parameters_extension',
    12: 'itu_t_extension'
  };

  var SCALABLE_MODES = ['data partitioning', 'spatial scalability', 'temporal scalability',
                        'reserved'];

  var PROFILES = { 1: 'High', 2: 'Spatially Scalable', 3: 'SNR Scalable',
                   4: 'Main', 5: 'Simple' };
  /* ISO/IEC 13818-2 Table 8-2: level_id — 4=High, 6=High-1440, 8=Main, 10=Low. */
  var LEVELS = { 4: 'High', 6: 'High-1440', 8: 'Main', 10: 'Low' };

  function unitName(code) {
    if (code >= 0x01 && code <= 0xAF) return 'slice';
    return UNIT_NAMES[code] || ('reserved_0x' + code.toString(16));
  }

  /* ----------------------------------------------------------- unit parsers */

  /** sequence_header: also used by containers to mine the track geometry. */
  function parseSequenceHeader(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var width = r.u('horizontal_size_value', 12);
    var height = r.u('vertical_size_value', 12);
    var aspect = r.u('aspect_ratio_information', 4);
    r.note(ASPECT_RATIOS[aspect] || 'reserved');
    var rateCode = r.u('frame_rate_code', 4);
    var fps = FRAME_RATES[rateCode] || 0;
    r.note(fps ? fps.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') + ' fps' : 'reserved');
    var br = r.u('bit_rate_value', 18);
    r.note(br ? MA.formatNum(br * 400) + ' bps' : 'variable');
    r.u('marker_bit', 1);
    var vbv = r.u('vbv_buffer_size_value', 10);
    r.note(MA.formatNum(vbv * 16 * 1024) + ' bits');
    r.u('constrained_parameters_flag', 1);
    var loadIntra = r.u('load_intra_quantiser_matrix', 1);
    if (loadIntra) {
      r.cond('load_intra_quantiser_matrix');
      matrix(r, 'intra_quantiser_matrix');
      r.endBlock();
    }
    var loadNonIntra = r.u('load_non_intra_quantiser_matrix', 1);
    if (loadNonIntra) {
      r.cond('load_non_intra_quantiser_matrix');
      matrix(r, 'non_intra_quantiser_matrix');
      r.endBlock();
    }
    return {
      tables: [MA.synSection('sequence_header', width + ' × ' + height +
                             (fps ? ', ' + fps.toFixed(3) + ' fps' : ''), r.rows)],
      info: { width: width, height: height, verticalSize: height,
              fps: fps || null,
              aspect: ASPECT_RATIOS[aspect] || null,
              bitrate: br ? br * 400 : null }
    };
  }

  /** 64-entry quantiser matrix, collapsed to one row like `matrix[64]`. */
  function matrix(r, name) {
    var vals = [];
    for (var i = 0; i < 64; i++) vals.push(r.u(name + '[' + i + ']', 8));
    var first = r.rows[r.rows.length - 64];
    r.rows.length -= 64;
    r.rows.push({
      name: name + '[64]', syntax: 'u(8)×64', bits: 512,
      value: '[' + vals.slice(0, 8).join(',') + ',…]',
      note: '64 entries, 8×8 zig-zag order',
      offset: first.offset, depth: first.depth
    });
  }

  function parseGroupStart(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var drop = r.u('drop_frame_flag', 1);
    var hh = r.u('time_code_hours', 5);
    var mm = r.u('time_code_minutes', 6);
    r.u('marker_bit', 1);
    var ss = r.u('time_code_seconds', 6);
    var pp = r.u('time_code_pictures', 6);
    var closed = r.u('closed_gop', 1);
    var broken = r.u('broken_link', 1);
    var tc = MA.pad(hh, 2) + ':' + MA.pad(mm, 2) + ':' + MA.pad(ss, 2) +
             (drop ? ';' : ':') + MA.pad(pp, 2);
    return { tables: [MA.synSection('group_start', 'time code ' + tc +
             (closed ? ', closed' : '') + (broken ? ', broken link' : ''), r.rows)] };
  }

  /** picture_start: returns the coding type too — containers need it for keyframes. */
  function parsePictureHeader(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var tref = r.u('temporal_reference', 10);
    var typeCode = r.u('picture_coding_type', 3);
    var typeName = PICTURE_TYPES[typeCode] || '?';
    r.note(typeName + ' picture');
    r.u('vbv_delay', 16, '0xFFFF means variable bit rate');
    if (typeCode === 2 || typeCode === 3) {
      r.cond('picture_coding_type == 2 || picture_coding_type == 3');
      r.u('full_pel_forward_vector', 1);
      r.u('forward_f_code', 3);
      r.endBlock();
    }
    if (typeCode === 3) {
      r.cond('picture_coding_type == 3');
      r.u('full_pel_backward_vector', 1);
      r.u('backward_f_code', 3);
      r.endBlock();
    }
    r.group('while ( nextbits() == 1 ) {');
    r.depth++;
    var guard = 0, extra;
    do {
      extra = r.u('extra_bit_picture', 1);
      if (extra) r.u('extra_information_picture', 8);
    } while (extra && guard++ < 64 && r.bitsLeft() > 0);
    r.depth--;
    r.rows.push({ name: '}', syntax: '', bits: '', value: '', note: '',
      offset: base + Math.floor(r.bitPos() / 8), depth: r.depth,
      group: true, closing: true });
    return {
      tables: [MA.synSection('picture_header', typeName + ', temporal_reference ' + tref, r.rows)],
      info: { type: typeName, temporalReference: tref }
    };
  }

  /* ------------------------------------------------------------ extensions */

  function parseExtension(bytes, base, ctx) {
    var r = new SR(bytes, { base: base, epb: false });
    var id = r.u('extension_start_code_identifier', 4);
    var name = EXT_NAMES[id] || ('extension ' + id);
    r.note(name);
    var info = null;

    if (id === 1) {                       /* sequence_extension */
      var pal = r.u('profile_and_level_indication', 8);
      var prof = PROFILES[(pal >> 4) & 7] || ('profile ' + ((pal >> 4) & 7));
      var lvl = LEVELS[pal & 15] || ('level ' + (pal & 15));
      r.note(prof + ' @ ' + lvl);
      var progressive = r.u('progressive_sequence', 1);
      r.note(progressive ? 'progressive' : 'interlaced');
      var cf = r.u('chroma_format', 2);
      r.note(CHROMA_FORMATS[cf] || 'reserved');
      var hExt = r.u('horizontal_size_extension', 2);
      var vExt = r.u('vertical_size_extension', 2);
      var brExt = r.u('bit_rate_extension', 12);
      r.u('marker_bit', 1);
      var vbvExt = r.u('vbv_buffer_size_extension', 8);
      r.u('low_delay', 1);
      var n = r.u('frame_rate_extension_n', 2);
      var d = r.u('frame_rate_extension_d', 5);
      r.note('fps × ' + (n + 1) + ' / ' + (d + 1));
      info = { profile: prof, level: lvl, progressive: progressive,
               chromaFormat: CHROMA_FORMATS[cf] || 'reserved',
               horizontalSizeExtension: hExt, verticalSizeExtension: vExt,
               bitRateExtension: brExt, vbvBufferSizeExtension: vbvExt,
               frameRateExtensionN: n, frameRateExtensionD: d };
      if (ctx && ctx.seq) {
        ctx.seq.width = (ctx.seq.width & 0xFFF) | (hExt << 12);
        ctx.seq.height = (ctx.seq.height & 0xFFF) | (vExt << 12);
        ctx.seq.verticalSize = ctx.seq.height;
        if (ctx.seq.fps && (n || d)) ctx.seq.fps = ctx.seq.fps * (n + 1) / (d + 1);
      }
    } else if (id === 2) {                /* sequence_display_extension */
      var fmt = r.u('video_format', 3);
      r.note(VIDEO_FORMATS[fmt] || '');
      var colour = r.u('colour_description', 1);
      if (colour) {
        r.cond('colour_description');
        r.u('colour_primaries', 8);
        r.u('transfer_characteristics', 8);
        r.u('matrix_coefficients', 8);
        r.endBlock();
      }
      var dw = r.u('display_horizontal_size', 14);
      r.u('marker_bit', 1);
      var dh = r.u('display_vertical_size', 14);
      info = { displayWidth: dw, displayHeight: dh, videoFormat: VIDEO_FORMATS[fmt] || '' };
    } else if (id === 3) {                /* quant_matrix_extension */
      var li = r.u('load_intra_quantiser_matrix', 1);
      if (li) {
        r.cond('load_intra_quantiser_matrix');
        matrix(r, 'intra_quantiser_matrix');
        r.endBlock();
      }
      var ln = r.u('load_non_intra_quantiser_matrix', 1);
      if (ln) {
        r.cond('load_non_intra_quantiser_matrix');
        matrix(r, 'non_intra_quantiser_matrix');
        r.endBlock();
      }
      var lci = r.u('load_chroma_intra_quantiser_matrix', 1);
      if (lci) {
        r.cond('load_chroma_intra_quantiser_matrix');
        matrix(r, 'chroma_intra_quantiser_matrix');
        r.endBlock();
      }
      var lcn = r.u('load_chroma_non_intra_quantiser_matrix', 1);
      if (lcn) {
        r.cond('load_chroma_non_intra_quantiser_matrix');
        matrix(r, 'chroma_non_intra_quantiser_matrix');
        r.endBlock();
      }
    } else if (id === 4) {                /* copyright_extension */
      r.u('copyright_flag', 1);
      r.u('copyright_identifier', 8);
      r.u('original_or_copy', 1);
      r.u('reserved', 7);
      r.u('marker_bit', 1);
      r.u('copyright_number_1', 20);
      r.u('marker_bit', 1);
      r.u('copyright_number_2', 22);
      r.u('marker_bit', 1);
      r.u('copyright_number_3', 22);
    } else if (id === 5) {                /* sequence_scalable_extension */
      var mode = r.u('scalable_mode', 2);
      r.note(SCALABLE_MODES[mode] || '');
      r.u('layer_id', 4);
      if (ctx) ctx.scalableMode = mode;
      if (mode === 1) {
        r.cond('scalable_mode == "spatial scalability"');
        r.u('lower_layer_prediction_horizontal_size', 14);
        r.u('marker_bit', 1);
        r.u('lower_layer_prediction_vertical_size', 14);
        r.u('horizontal_subsampling_factor_m', 5);
        r.u('horizontal_subsampling_factor_n', 5);
        r.u('vertical_subsampling_factor_m', 5);
        r.u('vertical_subsampling_factor_n', 5);
        r.endBlock();
      }
      if (mode === 2) {
        r.cond('scalable_mode == "temporal scalability"');
        var mux = r.u('picture_mux_enable', 1);
        if (mux) {
          r.cond('picture_mux_enable');
          r.u('mux_to_progressive_sequence', 1);
          r.endBlock();
        }
        r.u('picture_mux_order', 3);
        r.u('picture_mux_factor', 3);
        r.endBlock();
      }
    } else if (id === 7) {                /* picture_display_extension */
      r.group('for ( i = 0; i < number_of_frame_centre_offsets; i++ ) {');
      r.depth++;
      for (var i = 0; i < 3 && !r.overrun && r.bitsLeft() >= 34; i++) {
        r.u('frame_centre_horizontal_offset', 16);
        r.u('marker_bit', 1);
        r.u('frame_centre_vertical_offset', 16);
        r.u('marker_bit', 1);
      }
      r.depth--;
      r.rows.push({ name: '}', syntax: '', bits: '', value: '', note: '',
        offset: base + Math.floor(r.bitPos() / 8), depth: r.depth,
        group: true, closing: true });
    } else if (id === 8) {                /* picture_coding_extension */
      r.u('f_code[0][0] /* forward horizontal */', 4);
      r.u('f_code[0][1] /* forward vertical */', 4);
      r.u('f_code[1][0] /* backward horizontal */', 4);
      r.u('f_code[1][1] /* backward vertical */', 4);
      var dcPrec = r.u('intra_dc_precision', 2);
      r.note((8 + dcPrec) + ' bits');
      var ps = r.u('picture_structure', 2);
      r.note(['reserved', 'top field', 'bottom field', 'frame picture'][ps] || '');
      r.u('top_field_first', 1);
      r.u('frame_pred_frame_dct', 1);
      r.u('concealment_motion_vectors', 1);
      r.u('q_scale_type', 1);
      r.u('intra_vlc_format', 1);
      r.u('alternate_scan', 1);
      r.u('repeat_first_field', 1);
      r.u('chroma_420_type', 1);
      r.u('progressive_frame', 1);
      var composite = r.u('composite_display_flag', 1);
      if (composite) {
        r.cond('composite_display_flag');
        r.u('v_axis', 1);
        r.u('field_sequence', 3);
        r.u('sub_carrier', 1);
        r.u('burst_amplitude', 7);
        r.u('sub_carrier_phase', 8);
        r.endBlock();
      }
    } else if (id === 9) {                /* picture_spatial_scalable_extension */
      r.u('lower_layer_temporal_reference', 10);
      r.u('marker_bit', 1);
      r.u('lower_layer_horizontal_offset', 15);
      r.u('marker_bit', 1);
      r.u('lower_layer_vertical_offset', 15);
      r.u('spatial_temporal_weight_code_table_index', 2);
      r.u('lower_layer_progressive_frame', 1);
      r.u('lower_layer_deinterlaced_field_select', 1);
    } else if (id === 10) {               /* picture_temporal_scalable_extension */
      r.u('reference_select_code', 2);
      r.u('forward_temporal_reference', 10);
      r.u('marker_bit', 1);
      r.u('backward_temporal_reference', 10);
    }
    /* Every other extension id: the identifier row above is all we decode. */
    return { tables: [MA.synSection(name, '', r.rows)], info: info };
  }

  /* ---------------------------------------------------------------- slice */

  /** slice(): the header runs to the first macroblock; the MB layer is not expanded. */
  function parseSlice(bytes, base, code, ctx) {
    var r = new SR(bytes, { base: base, epb: false });
    var verticalSize = (ctx && ctx.seq && ctx.seq.verticalSize) || 0;
    var vpos = code & 0xFF;
    var ext = 0;

    if (verticalSize > 2800) {
      r.cond('vertical_size > 2800');
      ext = r.u('slice_vertical_position_extension', 3);
      r.endBlock();
    }
    var mbRow = ((ext << 7) + vpos - 1);
    r._rec('slice_vertical_position', '=', 0, vpos, 'macroblock row ' + mbRow);

    if (ctx && ctx.scalableMode != null) {
      r.cond('<sequence_scalable_extension() is present in the bitstream>');
      if (ctx.scalableMode === 0) {
        r.cond('scalable_mode == "data partitioning"');
        r.u('priority_breakpoint', 7);
        r.endBlock();
      }
      r.endBlock();
    }

    r.u('quantiser_scale_code', 5);

    /* The next bit is intra_slice_flag when it is 1, otherwise it is the
     * terminating extra_bit_slice of the slice header (§6.2.4). */
    var first = r.u('intra_slice_flag', 1);
    if (first) {
      r.cond('intra_slice_flag');
      r.u('intra_slice', 1);
      r.u('reserved_bits', 7);
      r.group('while ( nextbits() == 1 ) {');
      r.depth++;
      var guard = 0, extra;
      do {
        extra = r.u('extra_bit_slice', 1);
        if (extra) r.u('extra_information_slice', 8);
      } while (extra && guard++ < 64 && r.bitsLeft() > 0);
      r.depth--;
      r.rows.push({ name: '}', syntax: '', bits: '', value: '', note: '',
        offset: base + Math.floor(r.bitPos() / 8), depth: r.depth,
        group: true, closing: true });
      r.endBlock();
    } else {
      var last = r.rows[r.rows.length - 1];
      last.name = 'extra_bit_slice';
      last.note = '0 terminates the slice header';
    }

    r.group('do { macroblock( ) } while ( nextbits() != 0x000000000000000000000000 )');
    r.rows[r.rows.length - 1].note = 'macroblock layer — not expanded';

    return { tables: [MA.synSection('slice_header', 'mb_row ' + mbRow, r.rows)] };
  }

  /* ------------------------------------------------------------- assembly */

  /**
   * Syntax tables for one access unit / PES payload of MPEG-1/2 video.
   * @param {Uint8Array} payload  start-code framed bytes
   * @param {object} spec         { base, ctx }
   */
  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var base = spec.base || 0;
    var ctx = spec.ctx || (spec.ctx = {});
    var tables = [];
    var units = MA.annexBUnits(payload, payload.length);
    var maxUnits = 64;

    for (var i = 0; i < units.length && maxUnits-- > 0; i++) {
      var u = units[i];
      var code = payload[u.start];
      if (code == null) continue;
      var name = unitName(code);
      var ubase = base + u.start;
      var body = payload.subarray(u.start + 1, u.end);
      var scRow = {
        name: 'start_code_prefix + suffix', syntax: 'f(24)+u(8)', bits: 32,
        value: '0x000001' + MA.pad(code.toString(16), 2),
        note: name, offset: base + u.sc, depth: 0
      };

      try {
        if (code === 0xB3) {
          var seq = parseSequenceHeader(body, ubase + 1);
          seq.tables[0].rows.unshift(scRow);
          ctx.seq = seq.info;
          tables.push(seq.tables[0]);
        } else if (code === 0x00) {
          var pic = parsePictureHeader(body, ubase + 1);
          pic.tables[0].rows.unshift(scRow);
          tables.push(pic.tables[0]);
        } else if (code === 0xB5) {
          var ext = parseExtension(body, ubase + 1, ctx);
          ext.tables[0].rows.unshift(scRow);
          if (ext.info) {
            if (ext.info.profile) ctx.profile = ext.info.profile;
            if (ext.info.displayWidth && ctx.seq) {
              ctx.seq.displayWidth = ext.info.displayWidth;
              ctx.seq.displayHeight = ext.info.displayHeight;
            }
          }
          tables.push(ext.tables[0]);
        } else if (code === 0xB8) {
          var gop = parseGroupStart(body, ubase + 1);
          gop.tables[0].rows.unshift(scRow);
          tables.push(gop.tables[0]);
        } else if (code >= 0x01 && code <= 0xAF) {
          var sl = parseSlice(body, ubase + 1, code, ctx);
          sl.tables[0].rows.unshift(scRow);
          tables.push(sl.tables[0]);
        } else if (code === 0xB2) {
          var text = '';
          for (var k = 0; k < body.length && k < 64; k++) {
            var c = body[k];
            if (c >= 0x20 && c <= 0x7e) text += String.fromCharCode(c);
            else if (c !== 0) { text = ''; break; }
          }
          tables.push(MA.synSection('user_data', '', [scRow, {
            name: 'user_data', syntax: '', bits: '',
            value: text ? '"' + text + '"' : (u.end - u.start - 1) + ' bytes',
            note: '', offset: ubase + 1, depth: 0
          }]));
        } else {
          /* sequence_error / sequence_end / reserved — reported, not decoded. */
          tables.push(MA.synSection(name, '', [scRow, {
            name: 'payload', syntax: '', bits: '',
            value: (u.end - u.start - 1) + ' bytes', note: 'not decoded',
            offset: ubase + 1, depth: 0
          }]));
        }
      } catch (e) {
        tables.push(MA.synSection(name, 'parse error', [scRow, {
          name: 'error', syntax: '', bits: '', value: String(e && e.message || e),
          note: '', offset: ubase, depth: 0
        }]));
      }
    }
    if (!tables.length) {
      tables.push(MA.synSection('sample', 'No start-code unit could be extracted.', [{
        name: 'payload', syntax: '', bits: '', value: payload.length + ' bytes',
        note: '', offset: base, depth: 0
      }]));
    }
    return tables;
  }

  /**
   * Keyframe/type probe for containers: the picture_coding_type of the first
   * picture_start unit in `bytes` ('I' | 'P' | 'B' | 'D' | null).
   */
  function firstPictureType(bytes) {
    var units = MA.annexBUnits(bytes, bytes.length);
    for (var i = 0; i < units.length; i++) {
      if (bytes[units[i].start] !== 0x00) continue;
      var b = units[i].start + 1;
      if (b + 1 >= units[i].end || b + 1 >= bytes.length) continue;
      /* picture_coding_type sits at bit offset 10 of the picture header:
       * temporal_reference is b0(8) + top 2 bits of b1, then 3 bits of type. */
      var typeCode = (bytes[b + 1] >> 3) & 0x07;
      return PICTURE_TYPES[typeCode] || null;
    }
    return null;
  }

  MA.registerCodec('mpeg2', {
    id: 'mpeg2',
    name: 'MPEG-2 Video',
    parseSequenceHeader: parseSequenceHeader,
    parsePictureHeader: parsePictureHeader,
    parseExtension: parseExtension,
    parseSlice: parseSlice,
    firstPictureType: firstPictureType,
    buildSampleSyntax: buildSampleSyntax
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
