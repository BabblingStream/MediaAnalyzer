/* ============================================================================
 * MediaAnalyzer — codecs/av1.js
 *
 * AV1 bitstream syntax (AV1 Bitstream & Decoding Process Specification v1.0.0
 * with Errata 1, 2019-01-08).
 *
 * AV1 streams are a sequence of Open Bitstream Units. The header is LSB-first,
 * so this module reads through MA.SyntaxReaderLSB. The sequence header and the
 * configuration record are decoded in full; the uncompressed header is decoded
 * through the quantizer syntax and then stops where the remaining parameters
 * depend on fully decoded frame state.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var LSB = MA.SyntaxReaderLSB, syn = MA.synSection;

  /* AV1 §6.2.1 obu_type */
  var OBU_TYPES = {
    1: 'OBU_SEQUENCE_HEADER', 2: 'OBU_TEMPORAL_DELIMITER', 3: 'OBU_FRAME_HEADER',
    4: 'OBU_TILE_GROUP', 5: 'OBU_METADATA', 6: 'OBU_FRAME', 7: 'OBU_REDUNDANT_FRAME_HEADER',
    8: 'OBU_TILE_LIST', 15: 'OBU_PADDING'
  };
  function obuName(t) { return OBU_TYPES[t] || 'Reserved'; }

  var FRAME_TYPES = { 0: 'KEY_FRAME', 1: 'INTER_FRAME', 2: 'INTRA_ONLY_FRAME', 3: 'SWITCH_FRAME' };
  var COLOR_PRIMARIES = {
    1: 'BT.709', 2: 'Unspecified', 4: 'BT.470 System M', 5: 'BT.470 System B/G',
    6: 'BT.601', 7: 'SMPTE 240M', 8: 'Generic film', 9: 'BT.2020',
    10: 'SMPTE ST 428-1', 11: 'SMPTE RP 431-2 (DCI-P3)', 12: 'SMPTE EG 432-1 (P3 D65)',
    22: 'EBU Tech 3213-E'
  };
  var TRANSFER = {
    1: 'BT.709', 2: 'Unspecified', 4: 'BT.470 System M', 5: 'BT.470 System B/G',
    6: 'BT.601', 7: 'SMPTE 240M', 8: 'Linear', 9: 'Logarithmic (100:1)',
    10: 'Logarithmic (316.22777:1)', 11: 'xvYCC', 12: 'BT.1361',
    13: 'sRGB', 14: 'BT.2020 (10-bit)', 15: 'BT.2020 (12-bit)',
    16: 'SMPTE ST 2084 (PQ)', 17: 'SMPTE ST 428-1', 18: 'ARIB STD-B67 (HLG)'
  };
  var MATRIX = {
    0: 'Identity (GBR)', 1: 'BT.709', 2: 'Unspecified', 4: 'FCC', 5: 'BT.470 System B/G',
    6: 'BT.601', 7: 'SMPTE 240M', 8: 'YCgCo', 9: 'BT.2020 non-constant',
    10: 'BT.2020 constant', 11: 'SMPTE ST 2085', 12: 'Chromaticity-derived non-constant',
    13: 'Chromaticity-derived constant', 14: 'ICtCp'
  };

  /* AV1 §9 constants used by the syntax parsing. */
  var NUM_REF_FRAMES = 8, REFS_PER_FRAME = 7, TOTAL_REFS_PER_FRAME = 8;
  var MAX_SEGMENTS = 8, SEG_LVL_MAX = 8, PRIMARY_REF_NONE = 7;
  var MAX_LOOP_FILTER = 63;
  var MAX_TILE_COLS = 64, MAX_TILE_ROWS = 64, MAX_TILE_WIDTH = 4096;
  var MAX_TILE_AREA = 4096 * 2304;
  var SUPER_RES_DENOM_BITS = 3, SUPERRES_DENOM_MIN = 9, SUPERRES_NUM = 8;
  var SELECT_SCREEN_CONTENT_TOOLS = 2, SELECT_INTEGER_MV = 2;
  var SEG_BITS = [8, 6, 6, 6, 6, 3, 0, 0];
  var SEG_SIGNED = [1, 1, 1, 1, 1, 0, 0, 0];
  var SEG_MAX = [255, MAX_LOOP_FILTER, MAX_LOOP_FILTER, MAX_LOOP_FILTER, MAX_LOOP_FILTER, 7, 0, 0];

  /* ====================================================================== */

  function floorLog2(x) { var n = 0; while (x > 1) { x >>= 1; n++; } return n; }
  function ceilLog2(x) { var n = 0, p = 1; while (p < x) { p <<= 1; n++; } return n; }
  function tileLog2(blkSize, target) {
    var t = 0;
    while (t < 32 && (blkSize << t) < target) t++;
    return t;
  }
  function assign(r, name, value, note) {
    return r._rec(name, '=', 0, value, note || '');
  }

  /** uvLC() — the leading-zero count and the payload bits are one row. */
  function uvlc(r, name, note) {
    var lz = 0, bits = 0;
    while (lz < 32) {
      bits++;
      if (!r.u(1)) break;
      lz++;
    }
    if (lz >= 32) return r._rec(name, 'uvlc()', bits, Math.pow(2, 32) - 1, note);
    var v = 0;
    for (var i = 0; i < lz; i++) { v = v * 2 + r.u(1); bits++; }
    return r._rec(name, 'uvlc()', bits, (Math.pow(2, lz) - 1) + v, note);
  }

  /** ns( n ) — non-symmetric unsigned code. */
  function ns(r, name, n) {
    if (n <= 1) return 0;
    var w = floorLog2(n) + 1, m = (1 << w) - n;
    var v = r.f(name + '_v', w - 1);
    if (v < m) return v;
    var extra = r.f(name + '_extra_bit', 1);
    return (v << 1) - m + extra;
  }

  /** su( n ) — signed two's-complement literal. */
  function su(r, name, n) {
    var v = r.f(name, n);
    var signMask = Math.pow(2, n - 1);
    if (v & signMask) v -= 2 * signMask;
    return v;
  }

  /** LEB128 unsigned integer with a hard bound. */
  function leb128(data, pos, limit) {
    var v = 0, shift = 0, guard = 0;
    while (pos < limit && guard++ < 8) {
      var b = data[pos++];
      v += (b & 0x7f) * Math.pow(2, shift);
      if (!(b & 0x80)) break;
      shift += 7;
    }
    return { value: v, next: pos };
  }

  /**
   * Walk the OBUs of an AV1 stream.
   * @returns {Array} [{ offset, headerEnd, size, type, typeName, ext, payloadStart, payloadEnd }]
   */
  function scanOBUs(data, start, end, maxObus) {
    start = start || 0;
    end = end == null ? data.length : end;
    maxObus = maxObus || 4096;
    var out = [];
    var p = start;
    var guard = 0;
    while (p < end && guard++ < maxObus) {
      var obuStart = p;
      var h = data[p];
      if (h & 0x80) break;                                   // forbidden bit set
      var type = (h >> 3) & 0x0f;
      var extFlag = (h >> 2) & 1;
      var hasSize = (h >> 1) & 1;
      p += 1;
      var ext = null;
      if (extFlag && p < end) {
        var e = data[p++];
        ext = { temporalId: (e >> 5) & 7, spatialId: (e >> 3) & 7 };
      }
      var size = Infinity;
      var sizeBits = 0;
      if (hasSize) {
        var l = leb128(data, p, end);
        size = l.value;
        sizeBits = (l.next - p) * 8;
        p = l.next;
      }
      var payloadStart = p;
      var payloadEnd = hasSize ? Math.min(end, p + size) : end;
      out.push({
        offset: obuStart, headerEnd: p, size: payloadEnd - payloadStart,
        type: type, typeName: obuName(type), ext: ext,
        payloadStart: payloadStart, payloadEnd: payloadEnd, hasSize: hasSize,
        sizeBits: sizeBits
      });
      if (!hasSize) break;                                   // the rest of the stream is this OBU
      p = payloadEnd;
    }
    return out;
  }

  function obuHeaderRows(o, base) {
    var b = base + o.offset, rows = [];
    rows.push({ name: 'forbidden_bit', syntax: 'f(1)', bits: 1, value: 0, note: '', offset: b, depth: 0 });
    rows.push({ name: 'obu_type', syntax: 'f(4)', bits: 4, value: o.type, note: o.typeName, offset: b, depth: 0 });
    rows.push({ name: 'obu_extension_flag', syntax: 'f(1)', bits: 1, value: o.ext ? 1 : 0,
                note: '', offset: b, depth: 0 });
    rows.push({ name: 'obu_has_size_field', syntax: 'f(1)', bits: 1, value: o.hasSize ? 1 : 0,
                note: '', offset: b, depth: 0 });
    rows.push({ name: 'obu_reserved_1bit', syntax: 'f(1)', bits: 1, value: 0, note: '', offset: b, depth: 0 });
    if (o.ext) {
      rows.push({ name: 'temporal_id', syntax: 'f(3)', bits: 3, value: o.ext.temporalId,
                  note: '', offset: b + 1, depth: 0 });
      rows.push({ name: 'spatial_id', syntax: 'f(3)', bits: 3, value: o.ext.spatialId,
                  note: '', offset: b + 1, depth: 0 });
      rows.push({ name: 'extension_header_reserved_3bits', syntax: 'f(3)', bits: 3, value: 0,
                  note: '', offset: b + 1, depth: 0 });
    }
    if (o.hasSize) {
      rows.push({ name: 'obu_size', syntax: 'leb128()', bits: o.sizeBits, value: o.size,
                  note: '', offset: b + (o.ext ? 2 : 1), depth: 0 });
    } else {
      rows.push({ name: 'obu_size', syntax: '=', bits: 0, value: 'rest of stream',
                  note: 'no size field', offset: b, depth: 0 });
    }
    return rows;
  }

  /* ------------------------------------------------------- sequence header */

  function parseTimingInfo(r, info) {
    r.group('timing_info( )');
    r.depth++;
    var numUnits = r.f('num_units_in_display_tick', 32);
    var timeScale = r.f('time_scale', 32);
    if (numUnits > 0) info.fps = timeScale / numUnits;
    r.note(info.fps ? info.fps.toFixed(3) + ' fps' : '');
    var equal = r.f('equal_picture_interval', 1);
    info.equalPictureInterval = equal === 1;
    if (equal) {
      r.cond('equal_picture_interval');
      var upt = uvlc(r, 'num_ticks_per_picture_minus_1');
      info.numTicksPerPicture = upt + 1;
      r.endBlock();
    }
    r.endBlock();
  }

  function decoderModelInfo(r, info) {
    r.group('decoder_model_info( )');
    r.depth++;
    info.bufferDelayLengthMinus1 = r.f('buffer_delay_length_minus_1', 5);
    r.f('num_units_in_decoding_tick', 32);
    info.bufferRemovalTimeLengthMinus1 = r.f('buffer_removal_time_length_minus_1', 5);
    info.framePresentationTimeLengthMinus1 = r.f('frame_presentation_time_length_minus_1', 5);
    r.endBlock();
  }

  function operatingParametersInfo(r, info, op) {
    r.group('operating_parameters_info( op = ' + op + ' )');
    r.depth++;
    var n = info.bufferDelayLengthMinus1 + 1;
    r.f('decoder_buffer_delay[' + op + ']', n);
    r.f('encoder_buffer_delay[' + op + ']', n);
    r.f('low_delay_mode_flag[' + op + ']', 1);
    r.endBlock();
  }

  function parseColorConfig(r, info, profile) {
    r.group('color_config( )');
    r.depth++;
    var highBitdepth = r.f('high_bitdepth', 1);
    var bitDepth = 8, twelveBit = 0;
    if (profile === 2 && highBitdepth) {
      r.cond('seq_profile == 2 && high_bitdepth');
      twelveBit = r.f('twelve_bit', 1);
      bitDepth = twelveBit ? 12 : 10;
      r.endBlock();
    } else if (profile <= 2) {
      bitDepth = highBitdepth ? 10 : 8;
      assign(r, 'BitDepth', bitDepth);
    }
    info.bitDepth = bitDepth;
    info.twelveBit = twelveBit === 1;

    var mono;
    if (profile === 1) {
      mono = 0;
      assign(r, 'mono_chrome', 0, 'seq_profile == 1');
    } else {
      mono = r.f('mono_chrome', 1);
    }
    info.monochrome = mono === 1;
    info.numPlanes = info.monochrome ? 1 : 3;

    var desc = r.f('color_description_present_flag', 1);
    info.colorDescriptionPresent = desc === 1;
    var cp = 2, tc = 2, mc = 2;
    if (info.colorDescriptionPresent) {
      r.cond('color_description_present_flag');
      cp = r.f('color_primaries', 8);
      tc = r.f('transfer_characteristics', 8);
      mc = r.f('matrix_coefficients', 8);
      info.colorPrimariesRaw = cp;
      info.transferCharacteristicsRaw = tc;
      info.matrixCoefficientsRaw = mc;
      r.endBlock();
    }
    info.colorPrimaries = COLOR_PRIMARIES[cp] || cp;
    info.transferCharacteristics = TRANSFER[tc] || tc;
    info.matrixCoefficients = MATRIX[mc] || mc;

    if (info.monochrome) {
      info.colorRange = r.f('color_range', 1) === 1;
      assign(r, 'subsampling_x', 1);
      assign(r, 'subsampling_y', 1);
      assign(r, 'chroma_sample_position', 'CSP_UNKNOWN');
      assign(r, 'separate_uv_delta_q', 0, 'mono_chrome');
      info.chromaSubsampling = '4:0:0 (monochrome)';
      info.separateUvDeltaQ = false;
      r.endBlock();
      return;
    }

    if (info.colorDescriptionPresent && cp === 1 && tc === 13 && mc === 0) {
      /* BT.709 / sRGB / identity: RGB, full range, no colour_range bit. */
      r.cond('color_primaries == CP_BT_709 && transfer_characteristics == TC_SRGB && ' +
             'matrix_coefficients == MC_IDENTITY');
      info.colorRange = true;
      assign(r, 'color_range', 1);
      assign(r, 'subsampling_x', 0);
      assign(r, 'subsampling_y', 0);
      info.chromaSubsampling = '4:4:4';
      r.endBlock();
    } else {
      info.colorRange = r.f('color_range', 1) === 1;
      var sx = 1, sy = 1;
      if (profile === 0) {
        sx = 1; sy = 1;
        assign(r, 'subsampling_x', sx);
        assign(r, 'subsampling_y', sy);
      } else if (profile === 1) {
        sx = 0; sy = 0;
        assign(r, 'subsampling_x', sx);
        assign(r, 'subsampling_y', sy);
      } else {
        if (bitDepth === 12) {
          r.cond('BitDepth == 12');
          sx = r.f('subsampling_x', 1);
          if (sx) {
            r.cond('subsampling_x');
            sy = r.f('subsampling_y', 1);
            r.endBlock();
          } else {
            sy = 0;
          }
          r.endBlock();
        } else {
          sx = 1; sy = 0;
          assign(r, 'subsampling_x', sx);
          assign(r, 'subsampling_y', sy);
        }
      }
      info.chromaSubsampling = sx && sy ? '4:2:0' : sx && !sy ? '4:2:2' : !sx && !sy ? '4:4:4' : '4:4:0';
      info.subsamplingX = sx;
      info.subsamplingY = sy;
      if (sx && sy) {
        r.cond('subsampling_x && subsampling_y');
        info.chromaSamplePosition = r.f('chroma_sample_position', 2);
        r.endBlock();
      }
    }
    info.separateUvDeltaQ = r.f('separate_uv_delta_q', 1) === 1;
    r.endBlock();
  }

  function parseSequenceHeader(data, start, end, base) {
    var r = new LSB(data, { offset: start, length: end - start, base: base == null ? start : base });
    var info = {};
    try {
      r.depth++;
      r.group('sequence_header_obu( )');
      var profile = r.f('seq_profile', 3);
      info.seqProfile = profile;
      r.note('profile ' + profile);
      info.stillPicture = r.f('still_picture', 1) === 1;
      var reduced = r.f('reduced_still_picture_header', 1);
      info.reducedStillPictureHeader = reduced === 1;
      r.note(reduced ? 'reduced header (still picture only)' : 'full header');

      info.timingInfoPresent = 0;
      info.decoderModelInfoPresent = 0;
      info.initialDisplayDelayPresent = 0;
      info.operatingPointsCntMinus1 = 0;
      info.operatingPointIdc = [0];
      info.decoderModelPresentForOp = [0];
      info.seqTier = [0];

      if (reduced) {
        info.seqLevelIdx0 = r.f('seq_level_idx[0]', 5);
        assign(r, 'seq_tier[0]', 0);
        assign(r, 'OrderHintBits', 0);
        info.orderHintBits = 0;
        info.enableOrderHint = false;
      } else {
        info.timingInfoPresent = r.f('timing_info_present_flag', 1);
        if (info.timingInfoPresent) {
          r.cond('timing_info_present_flag');
          parseTimingInfo(r, info);
          info.decoderModelInfoPresent = r.f('decoder_model_info_present_flag', 1);
          if (info.decoderModelInfoPresent) {
            r.cond('decoder_model_info_present_flag');
            decoderModelInfo(r, info);
            r.endBlock();
          }
          r.endBlock();
        }
        info.initialDisplayDelayPresent = r.f('initial_display_delay_present_flag', 1);
        info.operatingPointsCntMinus1 = r.f('operating_points_cnt_minus_1', 5);
        r.group('for( i = 0; i <= operating_points_cnt_minus_1; i++ ) {');
        r.depth++;
        var ops = Math.min(info.operatingPointsCntMinus1, 31);
        for (var i = 0; i <= ops; i++) {
          info.operatingPointIdc[i] = r.f('operating_point_idc[' + i + ']', 12);
          var lvl = r.f('seq_level_idx[' + i + ']', 5);
          if (i === 0) info.seqLevelIdx0 = lvl;
          if (lvl > 7) {
            r.cond('seq_level_idx[' + i + '] > 7');
            info.seqTier[i] = r.f('seq_tier[' + i + ']', 1);
            r.endBlock();
          } else {
            info.seqTier[i] = 0;
          }
          if (info.decoderModelInfoPresent) {
            var dmp = r.f('decoder_model_present_for_this_op[' + i + ']', 1);
            info.decoderModelPresentForOp[i] = dmp;
            if (dmp) {
              r.cond('decoder_model_present_for_this_op[' + i + ']');
              operatingParametersInfo(r, info, i);
              r.endBlock();
            }
          }
          if (info.initialDisplayDelayPresent) {
            var idp = r.f('initial_display_delay_present_for_op[' + i + ']', 1);
            if (idp) {
              r.cond('initial_display_delay_present_for_op[' + i + ']');
              r.f('initial_display_delay_minus_1[' + i + ']', 4);
              r.endBlock();
            }
          }
        }
        r.endBlock();
      }
      r.note('operating points: ' + (info.operatingPointsCntMinus1 + 1));

      var wBits = r.f('frame_width_bits_minus_1', 4) + 1;
      var hBits = r.f('frame_height_bits_minus_1', 4) + 1;
      info.frameWidthBits = wBits;
      info.frameHeightBits = hBits;
      info.width = r.f('max_frame_width_minus_1', wBits) + 1;
      info.height = r.f('max_frame_height_minus_1', hBits) + 1;
      r.note(info.width + ' x ' + info.height);

      if (reduced) {
        info.frameIdNumbersPresent = false;
        assign(r, 'frame_id_numbers_present_flag', 0, 'reduced_still_picture_header');
        info.deltaFrameIdLengthMinus2 = 0;
        info.additionalFrameIdLengthMinus1 = 0;
      } else {
        info.frameIdNumbersPresent = r.f('frame_id_numbers_present_flag', 1) === 1;
        if (info.frameIdNumbersPresent) {
          r.cond('frame_id_numbers_present_flag');
          info.deltaFrameIdLengthMinus2 = r.f('delta_frame_id_length_minus_2', 4);
          info.additionalFrameIdLengthMinus1 = r.f('additional_frame_id_length_minus_1', 3);
          r.endBlock();
        }
      }
      info.idLen = info.additionalFrameIdLengthMinus1 + info.deltaFrameIdLengthMinus2 + 3;

      info.use128x128Superblock = r.f('use_128x128_superblock', 1) === 1;
      r.f('enable_filter_intra', 1);
      r.f('enable_intra_edge_filter', 1);
      info.enableScreenContent = true;

      if (reduced) {
        info.enableInterintraCompound = false;
        info.enableMaskedCompound = false;
        info.enableWarpedMotion = false;
        info.enableOrderHint = false;
        info.enableRefFrameMvs = false;
        info.forceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS;
        info.forceIntegerMv = SELECT_INTEGER_MV;
        info.orderHintBits = 0;
        assign(r, 'seq_force_screen_content_tools', SELECT_SCREEN_CONTENT_TOOLS, 'SELECT');
        assign(r, 'seq_force_integer_mv', SELECT_INTEGER_MV, 'SELECT');
        assign(r, 'OrderHintBits', 0);
      } else {
        r.cond('!reduced_still_picture_header');
        info.enableInterintraCompound = r.f('enable_interintra_compound', 1) === 1;
        info.enableMaskedCompound = r.f('enable_masked_compound', 1) === 1;
        info.enableWarpedMotion = r.f('enable_warped_motion', 1) === 1;
        r.f('enable_dual_filter', 1);
        info.enableOrderHint = r.f('enable_order_hint', 1) === 1;
        if (info.enableOrderHint) {
          r.cond('enable_order_hint');
          r.f('enable_jnt_comp', 1);
          info.enableRefFrameMvs = r.f('enable_ref_frame_mvs', 1) === 1;
          r.endBlock();
        } else {
          info.enableRefFrameMvs = false;
        }

        var chooseScc = r.f('seq_choose_screen_content_tools', 1);
        if (chooseScc) {
          r.cond('seq_choose_screen_content_tools');
          info.forceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS;
          assign(r, 'seq_force_screen_content_tools', SELECT_SCREEN_CONTENT_TOOLS, 'SELECT');
          r.endBlock();
        } else {
          info.forceScreenContentTools = r.f('seq_force_screen_content_tools', 1);
        }
        if (info.forceScreenContentTools > 0) {
          r.cond('seq_force_screen_content_tools > 0');
          var chooseMv = r.f('seq_choose_integer_mv', 1);
          if (chooseMv) {
            r.cond('seq_choose_integer_mv');
            info.forceIntegerMv = SELECT_INTEGER_MV;
            assign(r, 'seq_force_integer_mv', SELECT_INTEGER_MV, 'SELECT');
            r.endBlock();
          } else {
            info.forceIntegerMv = r.f('seq_force_integer_mv', 1);
          }
          r.endBlock();
        } else {
          info.forceIntegerMv = SELECT_INTEGER_MV;
        }
        if (info.enableOrderHint) {
          r.cond('enable_order_hint');
          info.orderHintBits = r.f('order_hint_bits_minus_1', 3) + 1;
          r.note('OrderHintBits = ' + info.orderHintBits);
          r.endBlock();
        } else {
          info.orderHintBits = 0;
          assign(r, 'OrderHintBits', 0);
        }
        r.endBlock();
      }

      info.enableSuperres = r.f('enable_superres', 1) === 1;
      info.enableCdef = r.f('enable_cdef', 1) === 1;
      info.enableRestoration = r.f('enable_restoration', 1) === 1;

      parseColorConfig(r, info, profile);
      info.filmGrainParamsPresent = r.f('film_grain_params_present', 1) === 1;

      r.endBlock();
      info.tables = [syn('sequence_header_obu( )',
        'profile ' + profile + ', ' + info.width + 'x' + info.height +
        (info.bitDepth ? ', ' + info.bitDepth + '-bit' : ''), r.rows)];
      return { rows: r.rows, info: info, tables: info.tables };
    } catch (e) {
      info.error = String(e && e.message || e);
      if (r.depth > 0) r.endBlock();
      return { rows: r.rows, info: info,
               tables: [syn('sequence_header_obu( )', 'parse stopped early', r.rows)] };
    }
  }

  function applySeqInfo(ctx, si) {
    Object.keys(si).forEach(function (k) {
      if (si[k] !== undefined && k !== 'error' && k !== 'tables') ctx[k] = si[k];
    });
  }

  /* -------------------------------------------------------- frame header */

  function readDeltaQ(r) {
    r.group('read_delta_q( )');
    r.depth++;
    var coded = r.f('delta_coded', 1);
    var v = 0;
    if (coded) {
      r.cond('delta_coded');
      v = su(r, 'delta_q', 7);
      r.endBlock();
    }
    r.endBlock();
    return v;
  }

  function superresParams(r, ctx, info) {
    r.group('superres_params( )');
    r.depth++;
    var denom = SUPERRES_NUM, use = 0;
    if (ctx.enableSuperres) {
      r.cond('enable_superres');
      use = r.f('use_superres', 1);
      r.endBlock();
    } else {
      assign(r, 'use_superres', 0);
    }
    if (use) {
      r.cond('use_superres');
      var coded = r.f('coded_denom', SUPER_RES_DENOM_BITS);
      denom = coded + SUPERRES_DENOM_MIN;
      r.note('SuperresDenom = ' + denom);
      r.endBlock();
    }
    info.superresDenom = denom;
    info.upscaledWidth = info.frameWidth;
    info.frameWidth = Math.floor((info.upscaledWidth * SUPERRES_NUM + (denom >> 1)) / denom);
    r.endBlock();
  }

  function frameSize(r, ctx, info, overrideFlag) {
    r.group('frame_size( )');
    r.depth++;
    if (overrideFlag) {
      r.cond('frame_size_override_flag');
      info.frameWidth = r.f('frame_width_minus_1', ctx.frameWidthBits || 16) + 1;
      info.frameHeight = r.f('frame_height_minus_1', ctx.frameHeightBits || 16) + 1;
      r.endBlock();
    } else {
      info.frameWidth = ctx.width || 0;
      info.frameHeight = ctx.height || 0;
      assign(r, 'FrameWidth', info.frameWidth, 'max_frame_width_minus_1 + 1');
      assign(r, 'FrameHeight', info.frameHeight, 'max_frame_height_minus_1 + 1');
    }
    superresParams(r, ctx, info);
    info.miCols = 2 * ((info.frameWidth + 7) >> 3);
    info.miRows = 2 * ((info.frameHeight + 7) >> 3);
    assign(r, 'MiCols', info.miCols);
    assign(r, 'MiRows', info.miRows);
    r.endBlock();
  }

  function renderSize(r, info) {
    r.group('render_size( )');
    r.depth++;
    var different = r.f('render_and_frame_size_different', 1);
    if (different) {
      r.cond('render_and_frame_size_different');
      info.renderWidth = r.f('render_width_minus_1', 16) + 1;
      info.renderHeight = r.f('render_height_minus_1', 16) + 1;
      r.endBlock();
    } else {
      info.renderWidth = info.upscaledWidth || info.frameWidth;
      info.renderHeight = info.frameHeight;
      assign(r, 'RenderWidth', info.renderWidth);
      assign(r, 'RenderHeight', info.renderHeight);
    }
    r.endBlock();
  }

  function frameSizeWithRefs(r, ctx, info) {
    r.group('frame_size_with_refs( )');
    r.depth++;
    var found = 0;
    for (var i = 0; i < REFS_PER_FRAME; i++) {
      found = r.f('found_ref', 1);
      if (found) break;
    }
    r.endBlock();
    if (found) {
      info.frameWidth = ctx.width || 0;
      info.frameHeight = ctx.height || 0;
      info.upscaledWidth = info.frameWidth;
      assign(r, 'FrameWidth', info.frameWidth, 'from reference frame');
      assign(r, 'FrameHeight', info.frameHeight, 'from reference frame');
      superresParams(r, ctx, info);
      info.miCols = 2 * ((info.frameWidth + 7) >> 3);
      info.miRows = 2 * ((info.frameHeight + 7) >> 3);
    } else {
      frameSize(r, ctx, info, 1);
      renderSize(r, info);
    }
  }

  function readInterpolationFilter(r) {
    r.group('read_interpolation_filter( )');
    r.depth++;
    var switchable = r.f('is_filter_switchable', 1);
    if (switchable) {
      assign(r, 'interpolation_filter', 'SWITCHABLE');
    } else {
      r.cond('!is_filter_switchable');
      r.f('interpolation_filter', 2);
      r.endBlock();
    }
    r.endBlock();
  }

  function temporalPointInfo(r, ctx) {
    r.group('temporal_point_info( )');
    r.depth++;
    r.f('frame_presentation_time', (ctx.framePresentationTimeLengthMinus1 || 0) + 1);
    r.endBlock();
  }

  function tileInfo(r, ctx, info) {
    r.group('tile_info( )');
    r.depth++;
    var sbShift = ctx.use128x128Superblock ? 5 : 4;
    var sbCols = ctx.use128x128Superblock ? ((info.miCols + 31) >> 5) : ((info.miCols + 15) >> 4);
    var sbRows = ctx.use128x128Superblock ? ((info.miRows + 31) >> 5) : ((info.miRows + 15) >> 4);
    var sbSize = sbShift + 2;
    var maxTileWidthSb = MAX_TILE_WIDTH >> sbSize;
    var maxTileAreaSb = MAX_TILE_AREA >> (2 * sbSize);
    var minLog2TileCols = tileLog2(maxTileWidthSb, sbCols);
    var maxLog2TileCols = tileLog2(1, Math.min(sbCols, MAX_TILE_COLS));
    var maxLog2TileRows = tileLog2(1, Math.min(sbRows, MAX_TILE_ROWS));
    var minLog2Tiles = Math.max(minLog2TileCols, tileLog2(maxTileAreaSb, sbRows * sbCols));

    var uniform = r.f('uniform_tile_spacing_flag', 1);
    var tileColsLog2 = 0, tileRowsLog2 = 0, tileCols = 1, tileRows = 1;
    if (uniform) {
      tileColsLog2 = minLog2TileCols;
      r.group('while ( TileColsLog2 < maxLog2TileCols ) {');
      r.depth++;
      while (tileColsLog2 < maxLog2TileCols) {
        if (!r.f('increment_tile_cols_log2', 1)) break;
        tileColsLog2++;
      }
      r.endBlock();
      var tileWidthSb = (sbCols + (1 << tileColsLog2) - 1) >> tileColsLog2;
      tileCols = Math.ceil(sbCols / tileWidthSb);
      var minLog2TileRows = Math.max(minLog2Tiles - tileColsLog2, 0);
      tileRowsLog2 = minLog2TileRows;
      r.group('while ( TileRowsLog2 < maxLog2TileRows ) {');
      r.depth++;
      while (tileRowsLog2 < maxLog2TileRows) {
        if (!r.f('increment_tile_rows_log2', 1)) break;
        tileRowsLog2++;
      }
      r.endBlock();
      var tileHeightSb = (sbRows + (1 << tileRowsLog2) - 1) >> tileRowsLog2;
      tileRows = Math.ceil(sbRows / tileHeightSb);
    } else {
      var widestTileSb = 0, startSb = 0, i;
      r.group('for( i = 0; startSb < sbCols; i++ ) {');
      r.depth++;
      for (i = 0; startSb < sbCols && i < MAX_TILE_COLS; i++) {
        var maxWidth = Math.min(sbCols - startSb, maxTileWidthSb);
        var widthMinus1 = ns(r, 'width_in_sbs_minus_1', maxWidth);
        var sizeSb = widthMinus1 + 1;
        if (sizeSb > widestTileSb) widestTileSb = sizeSb;
        startSb += sizeSb;
      }
      r.endBlock();
      tileCols = i;
      tileColsLog2 = tileLog2(1, tileCols);
      var maxTileAreaSb2 = minLog2Tiles > 0
        ? (sbRows * sbCols) >> (minLog2Tiles + 1) : sbRows * sbCols;
      var maxTileHeightSb = Math.max(Math.floor(maxTileAreaSb2 / Math.max(widestTileSb, 1)), 1);
      startSb = 0;
      r.group('for( i = 0; startSb < sbRows; i++ ) {');
      r.depth++;
      for (i = 0; startSb < sbRows && i < MAX_TILE_ROWS; i++) {
        var maxHeight = Math.min(sbRows - startSb, maxTileHeightSb);
        var heightMinus1 = ns(r, 'height_in_sbs_minus_1', maxHeight);
        startSb += heightMinus1 + 1;
      }
      r.endBlock();
      tileRows = i;
      tileRowsLog2 = tileLog2(1, tileRows);
    }
    if (tileColsLog2 > 0 || tileRowsLog2 > 0) {
      r.cond('TileColsLog2 > 0 || TileRowsLog2 > 0');
      info.contextUpdateTileId = r.f('context_update_tile_id', tileRowsLog2 + tileColsLog2);
      info.tileSizeBytes = r.f('tile_size_bytes_minus_1', 2) + 1;
      r.endBlock();
    } else {
      info.contextUpdateTileId = 0;
      assign(r, 'context_update_tile_id', 0);
    }
    info.tileCols = tileCols;
    info.tileRows = tileRows;
    info.tileColsLog2 = tileColsLog2;
    info.tileRowsLog2 = tileRowsLog2;
    r.endBlock();
  }

  function quantizationParams(r, ctx, info) {
    r.group('quantization_params( )');
    r.depth++;
    info.baseQIdx = r.f('base_q_idx', 8);
    info.deltaQYDc = readDeltaQ(r);
    if (ctx.numPlanes > 1) {
      r.cond('NumPlanes > 1');
      var diffUv = 0;
      if (ctx.separateUvDeltaQ) {
        diffUv = r.f('diff_uv_delta', 1);
      } else {
        assign(r, 'diff_uv_delta', 0);
      }
      info.deltaQUDc = readDeltaQ(r);
      info.deltaQUAc = readDeltaQ(r);
      if (diffUv) {
        r.cond('diff_uv_delta');
        info.deltaQVDc = readDeltaQ(r);
        info.deltaQVAc = readDeltaQ(r);
        r.endBlock();
      } else {
        info.deltaQVDc = info.deltaQUDc;
        info.deltaQVAc = info.deltaQUAc;
      }
      r.endBlock();
    }
    var usingQm = r.f('using_qmatrix', 1);
    info.usingQmatrix = usingQm === 1;
    if (usingQm) {
      r.cond('using_qmatrix');
      info.qmY = r.f('qm_y', 4);
      info.qmU = r.f('qm_u', 4);
      if (!ctx.separateUvDeltaQ) {
        info.qmV = info.qmU;
        assign(r, 'qm_v', info.qmU);
      } else {
        info.qmV = r.f('qm_v', 4);
      }
      r.endBlock();
    }
    r.endBlock();
  }

  function segmentationParams(r, ctx, info) {
    r.group('segmentation_params( )');
    r.depth++;
    var enabled = r.f('segmentation_enabled', 1);
    info.segmentationEnabled = enabled === 1;
    if (enabled) {
      r.cond('segmentation_enabled == 1');
      var updateData;
      if (info.primaryRefFrame === PRIMARY_REF_NONE) {
        assign(r, 'segmentation_update_map', 1);
        assign(r, 'segmentation_temporal_update', 0);
        updateData = 1;
      } else {
        var updateMap = r.f('segmentation_update_map', 1);
        if (updateMap === 1) {
          r.cond('segmentation_update_map == 1');
          r.f('segmentation_temporal_update', 1);
          r.endBlock();
        }
        updateData = r.f('segmentation_update_data', 1);
      }
      if (updateData) {
        r.cond('segmentation_update_data == 1');
        r.group('for( i = 0; i < MAX_SEGMENTS; i++ ) {');
        r.depth++;
        for (var i = 0; i < MAX_SEGMENTS; i++) {
          for (var j = 0; j < SEG_LVL_MAX; j++) {
            var featureEnabled = r.f('feature_enabled[' + i + '][' + j + ']', 1);
            if (featureEnabled === 1) {
              r.cond('feature_enabled == 1');
              var bitsToRead = SEG_BITS[j];
              if (SEG_SIGNED[j] === 1) {
                r.cond('Segmentation_Feature_Signed[ ' + j + ' ] == 1');
                su(r, 'feature_value[' + i + '][' + j + ']', 1 + bitsToRead);
                r.endBlock();
              } else if (bitsToRead > 0) {
                r.f('feature_value[' + i + '][' + j + ']', bitsToRead);
              }
              r.endBlock();
            }
          }
        }
        r.endBlock();
        r.endBlock();
      }
      r.endBlock();
    } else {
      r.note('segmentation disabled');
    }
    r.endBlock();
  }

  function deltaQParams(r, info) {
    r.group('delta_q_params( )');
    r.depth++;
    var present = 0;
    if ((info.baseQIdx || 0) > 0) {
      r.cond('base_q_idx > 0');
      present = r.f('delta_q_present', 1);
      r.endBlock();
    }
    if (present) {
      r.cond('delta_q_present');
      r.f('delta_q_res', 2);
      r.endBlock();
    }
    r.endBlock();
  }

  function parseFrameHeaderObu(data, start, end, base, ctx) {
    ctx = ctx || makeContext();
    var r = new LSB(data, { offset: start, length: end - start, base: base == null ? start : base });
    var info = {};
    try {
      r.depth++;
      r.group('uncompressed_header( )');
      var reduced = !!ctx.reducedStillPictureHeader;
      var frameIdLen = ctx.idLen || 0;
      var showExisting = 0;
      var ft = 0, showFrame = 1, errorResilient = 0;

      if (reduced) {
        info.frameType = 'KEY_FRAME';
        info.isKey = true;
        info.frameIsIntra = true;
        assign(r, 'show_existing_frame', 0, 'reduced_still_picture_header');
        assign(r, 'frame_type', 'KEY_FRAME');
        assign(r, 'show_frame', 1);
        assign(r, 'showable_frame', 0);
        info.showFrame = true;
      } else {
        showExisting = r.f('show_existing_frame', 1);
        if (showExisting) {
          r.cond('show_existing_frame == 1');
          info.frameToShowMapIdx = r.f('frame_to_show_map_idx', 3);
          if (ctx.decoderModelInfoPresent && !ctx.equalPictureInterval) {
            r.cond('decoder_model_info_present_flag && !equal_picture_interval');
            temporalPointInfo(r, ctx);
            r.endBlock();
          }
          info.refreshFrameFlags = 0;
          if (ctx.frameIdNumbersPresent) {
            r.cond('frame_id_numbers_present_flag');
            r.f('display_frame_id', frameIdLen);
            r.endBlock();
          }
          var refFrameType = ctx.refFrameType ? ctx.refFrameType[info.frameToShowMapIdx] : 1;
          info.frameType = FRAME_TYPES[refFrameType] || 'KEY_FRAME';
          info.isKey = info.frameType === 'KEY_FRAME';
          r.note('frame_type = RefFrameType[frame_to_show_map_idx] = ' + info.frameType);
          r.endBlock();
          r.endBlock();
          return {
            tables: [syn('uncompressed_header( )', 'show_existing_frame (' + info.frameType + ')', r.rows)],
            rows: r.rows, info: info
          };
        }
        ft = r.f('frame_type', 2);
        var frameType = FRAME_TYPES[ft] || '?';
        info.frameType = frameType;
        info.isKey = ft === 0;
        info.frameIsIntra = ft === 0 || ft === 2;
        r.note(frameType);
        showFrame = r.f('show_frame', 1);
        info.showFrame = showFrame === 1;
        if (showFrame && ctx.decoderModelInfoPresent && !ctx.equalPictureInterval) {
          r.cond('show_frame && decoder_model_info_present_flag && !equal_picture_interval');
          temporalPointInfo(r, ctx);
          r.endBlock();
        }
        if (showFrame) {
          info.showableFrame = ft !== 0;
          assign(r, 'showable_frame', info.showableFrame ? 1 : 0, 'frame_type != KEY_FRAME');
        } else {
          info.showableFrame = r.f('showable_frame', 1) === 1;
        }
        if (ft === 3 || (ft === 0 && showFrame)) {
          errorResilient = 1;
          assign(r, 'error_resilient_mode', 1);
        } else {
          errorResilient = r.f('error_resilient_mode', 1);
        }
        info.errorResilient = errorResilient === 1;
      }

      var disableCdf = r.f('disable_cdf_update', 1);
      info.disableCdfUpdate = disableCdf === 1;

      var forceInteger = 0, allowScc;
        if (ctx.forceScreenContentTools === SELECT_SCREEN_CONTENT_TOOLS) {
          r.cond('seq_force_screen_content_tools == SELECT_SCREEN_CONTENT_TOOLS');
          allowScc = r.f('allow_screen_content_tools', 1);
          r.endBlock();
        } else {
          allowScc = ctx.forceScreenContentTools;
          assign(r, 'allow_screen_content_tools', allowScc);
        }
        info.allowScreenContentTools = allowScc === 1;
        if (allowScc) {
          r.cond('allow_screen_content_tools');
          if (ctx.forceIntegerMv === SELECT_INTEGER_MV) {
            r.cond('seq_force_integer_mv == SELECT_INTEGER_MV');
            forceInteger = r.f('force_integer_mv', 1);
            r.endBlock();
          } else {
            forceInteger = ctx.forceIntegerMv;
            assign(r, 'force_integer_mv', forceInteger);
          }
          r.endBlock();
        }
        if (info.frameIsIntra) {
          forceInteger = 1;
          assign(r, 'force_integer_mv', 1, 'FrameIsIntra');
        }
        info.forceIntegerMv = forceInteger;

        if (ctx.frameIdNumbersPresent) {
          r.cond('frame_id_numbers_present_flag');
          info.currentFrameId = r.f('current_frame_id', frameIdLen);
          r.endBlock();
        } else {
          assign(r, 'current_frame_id', 0);
        }

        var frameSizeOverride;
        if (ft === 3) {
          frameSizeOverride = 1;
          assign(r, 'frame_size_override_flag', 1, 'SWITCH_FRAME');
        } else if (reduced) {
          frameSizeOverride = 0;
          assign(r, 'frame_size_override_flag', 0);
        } else {
          frameSizeOverride = r.f('frame_size_override_flag', 1);
        }
        info.frameSizeOverride = frameSizeOverride;
        if (ctx.orderHintBits > 0) {
          info.orderHint = r.f('order_hint', ctx.orderHintBits);
        } else {
          info.orderHint = 0;
          assign(r, 'order_hint', 0, 'OrderHintBits == 0');
        }

        if (info.frameIsIntra || errorResilient) {
          info.primaryRefFrame = PRIMARY_REF_NONE;
          assign(r, 'primary_ref_frame', 'PRIMARY_REF_NONE');
        } else {
          r.cond('!FrameIsIntra && !error_resilient_mode');
          info.primaryRefFrame = r.f('primary_ref_frame', 3);
          r.endBlock();
        }

        if (ctx.decoderModelInfoPresent) {
          r.cond('decoder_model_info_present_flag');
          var brtPresent = r.f('buffer_removal_time_present_flag', 1);
          if (brtPresent) {
            r.cond('buffer_removal_time_present_flag');
            for (var opNum = 0; opNum <= (ctx.operatingPointsCntMinus1 || 0); opNum++) {
              if (ctx.decoderModelPresentForOp && ctx.decoderModelPresentForOp[opNum]) {
                var opIdc = (ctx.operatingPointIdc && ctx.operatingPointIdc[opNum]) || 0;
                var inTemporalLayer = opIdc === 0 ? 1 : 0;
                var inSpatialLayer = opIdc === 0 ? 1 : 0;
                if (opIdc === 0 || (inTemporalLayer && inSpatialLayer)) {
                  var n = (ctx.bufferRemovalTimeLengthMinus1 || 0) + 1;
                  r.f('buffer_removal_time[' + opNum + ']', n);
                }
              }
            }
            r.endBlock();
          }
          r.endBlock();
        }

        var refreshAll = ft === 3 || (ft === 0 && showFrame);
        if (refreshAll) {
          info.refreshFrameFlags = (1 << NUM_REF_FRAMES) - 1;
          assign(r, 'refresh_frame_flags', 'allFrames');
        } else {
          info.refreshFrameFlags = r.f('refresh_frame_flags', 8);
        }

        if ((!info.frameIsIntra || info.refreshFrameFlags !== ((1 << NUM_REF_FRAMES) - 1)) &&
            errorResilient && ctx.enableOrderHint) {
          r.cond('error_resilient_mode && enable_order_hint');
          r.group('for( i = 0; i < NUM_REF_FRAMES; i++ ) {');
          r.depth++;
          for (var ri = 0; ri < NUM_REF_FRAMES; ri++) {
            r.f('ref_order_hint[' + ri + ']', ctx.orderHintBits);
          }
          r.endBlock();
          r.endBlock();
        }

        if (info.frameIsIntra) {
          frameSize(r, ctx, info, frameSizeOverride);
          renderSize(r, info);
          if (allowScc && info.upscaledWidth === info.frameWidth) {
            r.cond('allow_screen_content_tools && UpscaledWidth == FrameWidth');
            info.allowIntrabc = r.f('allow_intrabc', 1);
            r.endBlock();
          }
        } else {
          var shortSignaling = 0;
          if (ctx.enableOrderHint) {
            r.cond('enable_order_hint');
            shortSignaling = r.f('frame_refs_short_signaling', 1);
            if (shortSignaling) {
              r.cond('frame_refs_short_signaling');
              r.f('last_frame_idx', 3);
              r.f('gold_frame_idx', 3);
              r.endBlock();
            }
            r.endBlock();
          } else {
            assign(r, 'frame_refs_short_signaling', 0);
          }
          info.frameRefsShortSignaling = shortSignaling === 1;
          r.group('for( i = 0; i < REFS_PER_FRAME; i++ ) {');
          r.depth++;
          for (var rf = 0; rf < REFS_PER_FRAME; rf++) {
            if (!shortSignaling) r.f('ref_frame_idx[' + rf + ']', 3);
            if (ctx.frameIdNumbersPresent) {
              r.f('delta_frame_id_minus_1[' + rf + ']', (ctx.deltaFrameIdLengthMinus2 || 0) + 2);
            }
          }
          r.endBlock();
          if (frameSizeOverride && !errorResilient) {
            frameSizeWithRefs(r, ctx, info);
          } else {
            frameSize(r, ctx, info, frameSizeOverride);
            renderSize(r, info);
          }
          if (forceInteger) {
            info.allowHighPrecisionMv = false;
            assign(r, 'allow_high_precision_mv', 0, 'force_integer_mv');
          } else {
            info.allowHighPrecisionMv = r.f('allow_high_precision_mv', 1) === 1;
          }
          readInterpolationFilter(r);
          info.isMotionModeSwitchable = r.f('is_motion_mode_switchable', 1) === 1;
          if (errorResilient || !ctx.enableRefFrameMvs) {
            info.useRefFrameMvs = false;
            assign(r, 'use_ref_frame_mvs', 0);
          } else {
            r.cond('!error_resilient_mode && enable_ref_frame_mvs');
            info.useRefFrameMvs = r.f('use_ref_frame_mvs', 1) === 1;
            r.endBlock();
          }
          r.group('for( i = 0; i < REFS_PER_FRAME; i++ ) {');
          r.depth++;
          for (var sb = 0; sb < REFS_PER_FRAME; sb++) {
            assign(r, 'OrderHints[ LAST_FRAME + ' + sb + ' ]', 'RefOrderHint[ ref_frame_idx[' + sb + '] ]',
                   'reference order hint');
          }
          r.endBlock();
        }

        if (reduced || disableCdf) {
          assign(r, 'disable_frame_end_update_cdf', 1);
        } else {
          r.f('disable_frame_end_update_cdf', 1);
        }

        tileInfo(r, ctx, info);
        quantizationParams(r, ctx, info);
        segmentationParams(r, ctx, info);
        deltaQParams(r, info);
        r.note('remaining header (loop filter, CDEF, LR, tx mode, global motion, film grain) ' +
               'depends on decode state');
      r.endBlock();

      var sub = (info.frameType || '') + (info.frameWidth ? ', ' + info.frameWidth + 'x' +
                info.frameHeight : '') + (info.error ? ' — parse stopped early' : '');
      return { tables: [syn('uncompressed_header( )', sub, r.rows)], rows: r.rows, info: info };
    } catch (e) {
      info.error = String(e && e.message || e);
      if (r.depth > 0) r.endBlock();
      return { tables: [syn('uncompressed_header( )', 'parse stopped early', r.rows)],
               rows: r.rows, info: info };
    }
  }

  /* ------------------------------------------------- configuration record */

  /** AV1CodecConfigurationRecord (av1C box, §2.3 of the AV1 ISOBMFF binding). */
  function parseAv1C(br, end, base) {
    var start = br.pos;
    if (base == null) base = br.base + start;
    var rows = [];
    var b0 = br.u8at(start), b1 = br.u8at(start + 1), b2 = br.u8at(start + 2), b3 = br.u8at(start + 3);
    var info = {};

    rows.push({ name: 'marker', syntax: 'f(1)', bits: 1, value: (b0 >> 7) & 1, note: 'must be 1', offset: base, depth: 0 });
    var version = b0 & 0x7f;
    rows.push({ name: 'version', syntax: 'f(7)', bits: 7, value: version, note: '1', offset: base, depth: 0 });

    var profile = (b1 >> 5) & 7, level = b1 & 0x1f;
    info.seqProfile = profile;
    info.seqLevelIdx0 = level;
    rows.push({ name: 'seq_profile', syntax: 'f(3)', bits: 3, value: profile, note: '', offset: base + 1, depth: 0 });
    rows.push({ name: 'seq_level_idx_0', syntax: 'f(5)', bits: 5, value: level, note: '', offset: base + 1, depth: 0 });

    var tier = (b2 >> 7) & 1;
    var high = (b2 >> 6) & 1, twelve = (b2 >> 5) & 1, mono = (b2 >> 4) & 1;
    var subX = (b2 >> 3) & 1, subY = (b2 >> 2) & 1, csp = b2 & 3;
    rows.push({ name: 'seq_tier_0', syntax: 'f(1)', bits: 1, value: tier, note: tier ? 'High tier' : 'Main tier', offset: base + 2, depth: 0 });
    rows.push({ name: 'high_bitdepth', syntax: 'f(1)', bits: 1, value: high, note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'twelve_bit', syntax: 'f(1)', bits: 1, value: twelve, note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'monochrome', syntax: 'f(1)', bits: 1, value: mono, note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'chroma_subsampling_x', syntax: 'f(1)', bits: 1, value: subX, note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'chroma_subsampling_y', syntax: 'f(1)', bits: 1, value: subY, note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'chroma_sample_position', syntax: 'f(2)', bits: 2, value: csp,
                note: ['UNKNOWN', 'VERTICAL', 'COLOCATED', 'RESERVED'][csp], offset: base + 2, depth: 0 });

    var bitDepth = twelve ? 12 : (high ? 10 : 8);
    info.bitDepth = bitDepth;
    info.monochrome = !!mono;
    info.chromaSubsampling = mono ? '4:0:0 (monochrome)'
      : subX && subY ? '4:2:0' : subX && !subY ? '4:2:2' : !subX && !subY ? '4:4:4' : '4:4:0';

    rows.push({ name: 'reserved', syntax: 'f(3)', bits: 3, value: (b3 >> 5) & 7, note: '', offset: base + 3, depth: 0 });
    var delayPresent = (b3 >> 4) & 1;
    rows.push({ name: 'initial_presentation_delay_present', syntax: 'f(1)', bits: 1, value: delayPresent, note: '', offset: base + 3, depth: 0 });
    if (delayPresent) {
      rows.push({ name: 'initial_presentation_delay_minus_one', syntax: 'f(4)', bits: 4, value: b3 & 0x0f, note: '', offset: base + 3, depth: 0 });
      info.initialPresentationDelay = (b3 & 0x0f) + 1;
    } else {
      rows.push({ name: 'reserved', syntax: 'f(4)', bits: 4, value: b3 & 0x0f, note: '', offset: base + 3, depth: 0 });
    }
    var trailing = end - (start + 4);
    if (trailing > 0) {
      rows.push({ name: 'configOBUs', syntax: 'bytes(' + trailing + ')', bits: trailing * 8,
                  value: trailing + ' bytes', note: 'cached sequence header OBU(s)', offset: base + 4, depth: 0 });
      info.configObuBytes = trailing;
      try {
        var obus = scanOBUs(br.u8, start + 4, end, 16);
        for (var i = 0; i < obus.length; i++) {
          if (obus[i].type === 1) {
            var seq = parseSequenceHeader(br.u8, obus[i].payloadStart, obus[i].payloadEnd, obus[i].payloadStart);
            if (seq.info.width) {
              info.width = seq.info.width;
              info.height = seq.info.height;
              info.bitDepth = info.bitDepth || seq.info.bitDepth;
              info.chromaSubsampling = info.chromaSubsampling || seq.info.chromaSubsampling;
            }
            break;
          }
        }
      } catch (e) { /* the cached OBU is optional */ }
    }
    return { table: syn('AV1CodecConfigurationRecord',
      'av1C box — profile ' + profile + ', level ' + level + ', ' + bitDepth + '-bit', rows), info: info };
  }

  function makeContext() {
    return {
      codec: 'av1', width: null, height: null,
      seqProfile: 0, bitDepth: 8, numPlanes: 3, monochrome: false,
      separateUvDeltaQ: false, chromaSubsampling: '',
      frameWidthBits: 16, frameHeightBits: 16,
      idLen: 0, deltaFrameIdLengthMinus2: 0, additionalFrameIdLengthMinus1: 0,
      frameIdNumbersPresent: false, reducedStillPictureHeader: false, stillPicture: false,
      enableOrderHint: false, orderHintBits: 0, enableRefFrameMvs: false,
      enableWarpedMotion: false, enableSuperres: false, enableCdef: false, enableRestoration: false,
      forceScreenContentTools: SELECT_SCREEN_CONTENT_TOOLS,
      forceIntegerMv: SELECT_INTEGER_MV,
      decoderModelInfoPresent: false, equalPictureInterval: false,
      bufferDelayLengthMinus1: 0, bufferRemovalTimeLengthMinus1: 0,
      framePresentationTimeLengthMinus1: 0,
      operatingPointsCntMinus1: 0, operatingPointIdc: [0], decoderModelPresentForOp: [0],
      filmGrainParamsPresent: false, temporalId: 0, spatialId: 0,
      refFrameType: null
    };
  }

  function analyzeOBUs(data, base) {
    base = base || 0;
    var obus = scanOBUs(data, 0, data.length, 4096);
    var tables = [];
    var info = { obuCount: obus.length, obuTypes: {} };
    var ctx = makeContext();

    obus.forEach(function (o, i) {
      info.obuTypes[o.typeName] = (info.obuTypes[o.typeName] || 0) + 1;
      if (o.ext) { ctx.temporalId = o.ext.temporalId; ctx.spatialId = o.ext.spatialId; }
      var header = obuHeaderRows(o, base);
      if (o.type === 1) {
        var seq = parseSequenceHeader(data, o.payloadStart, o.payloadEnd, base + o.payloadStart);
        applySeqInfo(ctx, seq.info);
        Object.assign(info, {
          seqProfile: seq.info.seqProfile, width: seq.info.width, height: seq.info.height,
          bitDepth: seq.info.bitDepth, chromaSubsampling: seq.info.chromaSubsampling,
          colorPrimaries: seq.info.colorPrimaries, transferCharacteristics: seq.info.transferCharacteristics,
          matrixCoefficients: seq.info.matrixCoefficients, fps: seq.info.fps,
          stillPicture: seq.info.stillPicture
        });
        if (i < 4) tables.push(syn('sequence_header_obu( )',
          'profile ' + seq.info.seqProfile + ', ' + (seq.info.width || '?') + 'x' +
          (seq.info.height || '?') + ', ' + seq.info.bitDepth + '-bit',
          header.concat(seq.rows)));
      } else if (o.type === 3 || o.type === 6) {
        var fh = parseFrameHeaderObu(data, o.payloadStart, o.payloadEnd,
                                     base + o.payloadStart, ctx);
        if (i < 4) tables.push(syn(o.typeName, (fh.info.frameType || '') + ' ' + o.size + ' bytes',
                                   header.concat(fh.rows)));
        info.frameType = fh.info.frameType;
        info.isKey = fh.info.isKey;
      } else if (i < 4) {
        var payloadRows = [];
        if (o.type === 2) {
          payloadRows.push({ name: 'SeenFrameHeader', syntax: '=', bits: 0, value: 0, note: '',
                             offset: base + o.payloadStart, depth: 0 });
        }
        tables.push(syn(o.typeName, o.size + ' bytes', header.concat(payloadRows)));
      }
    });

    if (!tables.length) {
      tables.push(syn('AV1 OBU stream', obus.length + ' OBU(s), none decodable', [
        { name: 'obu_count', syntax: '', bits: '', value: obus.length, note: '', offset: base, depth: 0 }
      ]));
    }
    return { tables: tables, info: info, ctx: ctx, obus: obus };
  }

  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    return analyzeOBUs(payload, spec.base || 0).tables;
  }

  function analyzeIVF(data) {
    var res = MA.readIvf(data, 'AV01');
    if (!res) return null;
    var ctx = makeContext();
    var tables = [syn('IVF / AV1 stream', res.info.width + 'x' + res.info.height, [
      { name: 'fourcc', syntax: 'L(4)', bits: 32, value: "'AV01'", note: '', offset: 8, depth: 0 },
      { name: 'width', syntax: 'L(2)', bits: 16, value: res.info.width, note: '', offset: 12, depth: 0 },
      { name: 'height', syntax: 'L(2)', bits: 16, value: res.info.height, note: '', offset: 14, depth: 0 },
      { name: 'frame_count', syntax: 'L(4)', bits: 32, value: res.info.frameCount, note: '', offset: 24, depth: 0 }
    ])];
    if (res.frames.length) {
      var f0 = res.frames[0];
      var first = analyzeOBUs(data.subarray(f0.offset, f0.offset + f0.size), f0.offset);
      tables = tables.concat(first.tables);
      Object.assign(res.info, {
        seqProfile: first.info.seqProfile, bitDepth: first.info.bitDepth,
        chromaSubsampling: first.info.chromaSubsampling
      });
      if (first.info.width) { ctx.width = first.info.width; ctx.height = first.info.height; }
    }
    res.frames.forEach(function (f) { f.codec = 'av1'; });
    return {
      tables: tables, frames: res.frames,
      track: { id: 1, type: 'video', codec: 'av1', codecName: 'AV1',
               width: res.info.width, height: res.info.height,
               fps: res.info.fps, sampleCount: res.frames.length,
               profile: 'Profile ' + (res.info.seqProfile != null ? res.info.seqProfile : '?') },
      info: res.info, ctx: ctx
    };
  }

  MA.registerCodec('av1', {
    id: 'av1',
    name: 'AV1',
    scanOBUs: scanOBUs,
    obuTypeName: obuName,
    parseSequenceHeader: parseSequenceHeader,
    parseFrameHeader: parseFrameHeaderObu,
    parseAv1C: parseAv1C,
    analyzeOBUs: analyzeOBUs,
    buildSampleSyntax: buildSampleSyntax,
    makeContext: makeContext,
    analyzeIVF: analyzeIVF
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
