/* ============================================================================
 * MediaAnalyzer — codecs/av2.js
 *
 * AV2 bitstream syntax, following "AV2 Bitstream & Decoding Process
 * Specification v1.0.0 (2026-05-28)".
 *
 * AV2 streams are a sequence of Open Bitstream Units (OBUs). Annex B defines a
 * length-delimited packing: leb128 num_bytes_in_obu followed by the OBU. The
 * OBU header is one byte (extension flag, 5-bit type, 2-bit temporal layer),
 * optionally extended by one byte carrying the embedded and extended layer ids.
 *
 * The sequence header and the frame header are decoded with the field order and
 * widths of the v1.0.0 specification. The frame header stops at the point where
 * the remaining syntax depends on fully decoded reference-frame state; the
 * table says so rather than guessing.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var LSB = MA.SyntaxReaderLSB, syn = MA.synSection;

  /* AV2 §6.2.2 Table 6.1 — obu_type */
  var OBU_TYPES = {
    0: 'Reserved',
    1: 'OBU_SEQUENCE_HEADER', 2: 'OBU_TEMPORAL_DELIMITER', 3: 'OBU_MULTI_FRAME_HEADER',
    4: 'OBU_CLOSED_LOOP_KEY', 5: 'OBU_OPEN_LOOP_KEY', 6: 'OBU_LEADING_TILE_GROUP',
    7: 'OBU_REGULAR_TILE_GROUP', 8: 'OBU_METADATA_SHORT', 9: 'OBU_METADATA_GROUP',
    10: 'OBU_SWITCH', 11: 'OBU_LEADING_SEF', 12: 'OBU_REGULAR_SEF',
    13: 'OBU_LEADING_TIP', 14: 'OBU_REGULAR_TIP', 15: 'OBU_BUFFER_REMOVAL_TIMING',
    16: 'OBU_LAYER_CONFIGURATION_RECORD', 17: 'OBU_ATLAS_SEGMENT',
    18: 'OBU_OPERATING_POINT_SET', 19: 'OBU_BRIDGE_FRAME', 20: 'OBU_MSDO',
    21: 'OBU_RAS_FRAME', 22: 'OBU_QUANTIZATION_MATRIX', 23: 'OBU_FILM_GRAIN',
    24: 'OBU_CONTENT_INTERPRETATION', 25: 'OBU_PADDING'
  };
  function obuName(t) { return OBU_TYPES[t] || 'Reserved'; }

  /* AV2 §9 constants used by the syntax parsing. */
  var MAX_NUM_MLAYERS = 8, MAX_NUM_TLAYERS = 4, MOTION_MODES = 5;
  var REFS_PER_FRAME = 7, NUM_REF_FRAMES = 16;
  var MAX_REF_MV_STACK_SIZE = 6, MAX_REF_BV_STACK_SIZE = 4;
  var NUM_CUSTOM_QMS = 15, MAX_SEGMENTS = 16, SEG_LVL_MAX = 3;
  var MAXQ_BITS = 351;                       /* MAXQ_8_BITS + 4 * MAXQ_OFFSET */
  var MAX_TILE_COLS = 64, MAX_TILE_ROWS = 64, MAX_TILE_WIDTH = 4096;
  var MAX_TILE_AREA = 4096 * 2304;
  var SEG_BITS = [9, 0, 0], SEG_SIGNED = [1, 0, 0], SEG_MAX = [MAXQ_BITS, 0, 0];

  /* Block sizes are keyed by their size in luma samples. */
  var SB_INFO = {
    64: { wide: 16, log2: 4 },      /* BLOCK_64X64  */
    128: { wide: 32, log2: 5 },     /* BLOCK_128X128 */
    256: { wide: 64, log2: 6 }      /* BLOCK_256X256 */
  };
  function sbInfo(size) { return SB_INFO[size] || SB_INFO[64]; }

  /* AV2 §9.6 Tile_*_Scaling_Factor[2][31] (reserved entries never signalled). */
  var TILE_WIDTH_SCALE = [
    [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
     8, 8, 8, 8, 4, 4, 4, 4, 4, 4, 4],
    [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 8, 8, 8, 8, 16, 16,
     16, 16, 4, 4, 4, 4, 4, 4, 4, 4, 4]
  ];
  var TILE_AREA_SCALE = [
    [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 8, 8, 8, 8, 16, 16,
     16, 16, 4, 4, 4, 4, 4, 4, 4, 4, 4],
    [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 16, 16, 16, 16, 32, 32,
     32, 32, 4, 4, 4, 4, 4, 4, 4, 4, 4]
  ];
  function scaleAt(tbl, tier, level) {
    if (level < 0 || level > 30) return 4;
    return (tbl[tier ? 1 : 0] || tbl[0])[level] || 4;
  }

  /* Selector values. */
  var SELECT_SCREEN_CONTENT_TOOLS = 2, SELECT_INTEGER_MV = 2;
  var PRIMARY_REF_NONE = 7;
  var TIP_FRAME_DISABLED = 0, TIP_FRAME_AS_OUTPUT = 1;
  var CHROMA_420 = 0, CHROMA_400 = 1, CHROMA_444 = 2, CHROMA_422 = 3;

  /* ====================================================================== */

  function floorLog2(x) { var n = 0; while (x > 1) { x >>= 1; n++; } return n; }
  function ceilLog2(x) { var n = 0, p = 1; while (p < x) { p <<= 1; n++; } return n; }
  function tileLog2(blkSize, target) {
    var t = 0;
    while (t < 32 && (blkSize << t) < target) t++;
    return t;
  }
  function uniformEligible(log2, sbCount) {
    return (sbCount & ((1 << log2) - 1)) === 0;
  }

  /** uvlc() — the leading-zero count and the payload bits are one row. */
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

  /** svlc() — signed mapping over uvlc(). */
  function svlc(r, name, note) {
    var v = uvlc(r, name, note);
    var half = (v + 1) >> 1;
    return (v & 1) ? half : -half;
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

  /** An inferred / computed value, displayed as name = value. */
  function assign(r, name, value, note) {
    return r._rec(name, '=', 0, value, note || '');
  }

  /* ------------------------------------------------------------------ OBU */

  /** LEB128 (Annex B num_bytes_in_obu). */
  function leb128(data, pos, limit) {
    var v = 0, shift = 0, n = 0;
    while (pos + n < limit && n < 8) {
      var b = data[pos + n];
      n++;
      v += (b & 0x7f) * Math.pow(2, shift);
      shift += 7;
      if ((b & 0x80) === 0) break;
    }
    return { value: v, bytes: n, next: pos + n };
  }

  /** obu_header() — one byte plus an optional extension byte. */
  function readObuHeader(data, p, limit) {
    if (p >= limit) return null;
    var h = data[p];
    var extFlag = (h >> 7) & 1;
    var type = (h >> 2) & 0x1f;
    var tlayer = h & 0x03;
    var mlayer = 0, xlayer = 0, headerLen = 1;
    if (extFlag) {
      if (p + 1 >= limit) return null;
      var e = data[p + 1];
      mlayer = (e >> 5) & 0x07;
      xlayer = e & 0x1f;
      headerLen = 2;
    }
    return {
      extFlag: extFlag, type: type, tlayer: tlayer, mlayer: mlayer,
      xlayer: xlayer, headerLen: headerLen
    };
  }

  /**
   * Walk a length-delimited OBU bitstream (Annex B).
   * @returns {Array} [{ offset, lebStart, lebBytes, size, headerLen, extFlag,
   *                     type, typeName, tlayer, mlayer, xlayer,
   *                     payloadStart, payloadEnd }]
   */
  function scanOBUs(data, start, end, maxObus) {
    start = start || 0;
    end = end == null ? data.length : end;
    maxObus = maxObus || 4096;
    var out = [];
    var p = start, guard = 0;

    while (p < end && guard++ < maxObus) {
      var obuStart = p;
      var l = leb128(data, p, end);
      if (l.bytes === 0 || l.value <= 0) break;
      var hdrStart = l.next;
      var obuEnd = hdrStart + l.value;
      if (obuEnd > end) {
        /* The declared length runs past the buffer: treat the remainder as one
         * OBU rather than inventing boundaries. */
        obuEnd = end;
      }
      var hdr = readObuHeader(data, hdrStart, obuEnd);
      if (!hdr) break;
      out.push({
        offset: hdrStart, lebStart: obuStart, lebBytes: l.bytes,
        size: l.value, headerLen: hdr.headerLen, extFlag: hdr.extFlag,
        type: hdr.type, typeName: obuName(hdr.type), tlayer: hdr.tlayer,
        mlayer: hdr.mlayer, xlayer: hdr.xlayer,
        payloadStart: hdrStart + hdr.headerLen, payloadEnd: obuEnd
      });
      if (obuEnd <= obuStart) break;
      p = obuEnd;
    }
    return out;
  }

  function isFrameObu(t) {
    return t === 4 || t === 5 || t === 6 || t === 7 || t === 10 || t === 11 ||
           t === 12 || t === 13 || t === 14 || t === 19 || t === 21;
  }
  function isSefObu(t) { return t === 11 || t === 12; }
  function isTipObu(t) { return t === 13 || t === 14; }

  /** Rows for obu_header() plus the Annex B length field. */
  function obuHeaderRows(o, base) {
    var b = o.offset, rows = [];
    rows.push({ name: 'num_bytes_in_obu', syntax: 'leb128()', bits: o.lebBytes * 8,
                value: o.size, note: '', offset: o.lebStart, depth: 0 });
    rows.push({ name: 'obu_header_extension_flag', syntax: 'f(1)', bits: 1,
                value: o.extFlag, note: '', offset: b, depth: 0 });
    rows.push({ name: 'obu_type', syntax: 'f(5)', bits: 5, value: o.type,
                note: o.typeName, offset: b, depth: 0 });
    rows.push({ name: 'obu_tlayer_id', syntax: 'f(2)', bits: 2, value: o.tlayer,
                note: '', offset: b, depth: 0 });
    if (o.extFlag) {
      rows.push({ name: 'obu_mlayer_id', syntax: 'f(3)', bits: 3, value: o.mlayer,
                  note: '', offset: b + 1, depth: 0 });
      rows.push({ name: 'obu_xlayer_id', syntax: 'f(5)', bits: 5, value: o.xlayer,
                  note: '', offset: b + 1, depth: 0 });
    }
    return rows;
  }

  /* ------------------------------------------------------ sequence header */

  function applySeqInfo(ctx, si) {
    Object.keys(si).forEach(function (k) {
      if (si[k] !== undefined && k !== 'error') ctx[k] = si[k];
    });
    if (si.use256 !== undefined) ctx.sbSize = si.use256 ? 256 : (si.use128 ? 128 : 64);
  }

  function setChromaFormatAndBitDepth(r, info) {
    r.group('set_chroma_format_and_bit_depth( )');
    r.depth++;
    var cf = info.chromaFormatIdc;
    var subX = 1, subY = 1;
    if (cf === CHROMA_420) { subX = 1; subY = 1; }
    else if (cf === CHROMA_444) { subX = 0; subY = 0; }
    else if (cf === CHROMA_422) { subX = 1; subY = 0; }
    else if (cf === CHROMA_400) { subX = 1; subY = 1; }
    info.monochrome = cf === CHROMA_400;
    info.numPlanes = info.monochrome ? 1 : 3;
    info.subsamplingX = subX;
    info.subsamplingY = subY;
    info.bitDepth = info.bitDepthIdc === 1 ? 8 : 10;
    info.maxQ = info.bitDepthIdc === 1 ? 255 : MAXQ_BITS;
    assign(r, 'SubsamplingX', subX);
    assign(r, 'SubsamplingY', subY);
    assign(r, 'BitDepth', info.bitDepth, info.bitDepthIdc === 1 ? '8-bit' : '10-bit');
    assign(r, 'MaxQ', info.maxQ);
    assign(r, 'Monochrome', info.monochrome ? 1 : 0);
    assign(r, 'NumPlanes', info.numPlanes);
    r.endBlock();
  }

  function seqDecoderModelInfo(r) {
    r.group('seq_decoder_model_info( )');
    r.depth++;
    uvlc(r, 'decoder_buffer_delay');
    uvlc(r, 'encoder_buffer_delay');
    r.f('low_delay_mode_flag', 1);
    r.endBlock();
  }

  function timeInfo(r) {
    r.group('timing_info( )');
    r.depth++;
    r.f('num_units_in_display_tick', 32);
    var timeScale = r.f('time_scale', 32);
    var equal = r.f('equal_picture_interval', 1);
    if (equal) {
      r.cond('equal_picture_interval');
      uvlc(r, 'num_ticks_per_picture_minus_1');
      r.endBlock();
    }
    void timeScale;
    r.endBlock();
  }

  function segInfo(r, numSegments) {
    r.group('seg_info( numSegments = ' + numSegments + ' )');
    r.depth++;
    r.group('for( i = 0; i < numSegments; i++ ) {');
    r.depth++;
    for (var i = 0; i < numSegments; i++) {
      for (var j = 0; j < SEG_LVL_MAX; j++) {
        var enabled = r.f('feature_enabled[' + i + '][' + j + ']', 1);
        if (enabled === 1) {
          r.cond('feature_enabled == 1');
          var bitsToRead = SEG_BITS[j], limit = SEG_MAX[j];
          if (SEG_SIGNED[j] === 1) {
            r.cond('Segmentation_Feature_Signed[ ' + j + ' ] == 1');
            su(r, 'feature_value[' + i + '][' + j + ']', 1 + bitsToRead);
            r.endBlock();
          } else {
            r.f('feature_value[' + i + '][' + j + ']', bitsToRead);
          }
          void limit;
          r.endBlock();
        }
      }
    }
    r.endBlock();
    r.endBlock();
  }

  function sequencePartitionConfig(r, info) {
    r.group('sequence_partition_config( )');
    r.depth++;
    info.use256 = r.f('use_256x256_superblock', 1);
    if (!info.use256) {
      r.cond('!use_256x256_superblock');
      info.use128 = r.f('use_128x128_superblock', 1);
      r.endBlock();
    } else {
      info.use128 = 0;
    }
    var enableSdp;
    if (info.monochrome) {
      enableSdp = 0;
      assign(r, 'enable_sdp', 0, 'Monochrome');
    } else {
      enableSdp = r.f('enable_sdp', 1);
    }
    if (enableSdp && !info.singlePictureHeaderFlag) {
      r.cond('enable_sdp && !single_picture_header_flag');
      r.f('enable_extended_sdp', 1);
      r.endBlock();
    }
    var extPart = r.f('enable_ext_partitions', 1);
    if (extPart) {
      r.cond('enable_ext_partitions');
      r.f('enable_uneven_4way_partitions', 1);
      r.endBlock();
    }
    var reduceAspect = r.f('reduce_pb_aspect_ratio', 1);
    if (reduceAspect) {
      r.cond('reduce_pb_aspect_ratio');
      r.f('max_pb_aspect_ratio_log2_minus_1', 1);
      r.endBlock();
    }
    r.endBlock();
  }

  function sequenceSegmentConfig(r, info) {
    r.group('sequence_segment_config( )');
    r.depth++;
    info.enableExtSeg = r.f('enable_ext_seg', 1);
    info.maxSegments = info.enableExtSeg ? 16 : 8;
    r.note('MaxSegments = ' + info.maxSegments);
    info.seqSegInfoPresentFlag = r.f('seq_seg_info_present_flag', 1);
    if (info.seqSegInfoPresentFlag) {
      r.cond('seq_seg_info_present_flag');
      info.seqAllowSegInfoChange = r.f('seq_allow_seg_info_change', 1);
      segInfo(r, info.maxSegments);
      r.endBlock();
    }
    r.endBlock();
  }

  function sequenceIntraConfig(r, info) {
    r.group('sequence_intra_config( )');
    r.depth++;
    r.f('enable_dip', 1);
    r.f('enable_intra_edge_filter', 1);
    r.f('enable_mrls', 1);
    r.f('enable_cfl_intra', 1);
    if (info.monochrome) {
      assign(r, 'cfl_ds_filter_index', 0, 'Monochrome');
    } else {
      r.f('cfl_ds_filter_index', 2);
    }
    r.f('enable_mhccp', 1);
    r.f('enable_ibp', 1);
    r.endBlock();
  }

  function sequenceInterConfig(r, info) {
    r.group('sequence_inter_config( )');
    r.depth++;
    info.seqEnabledMotionModes = [0, 0, 0, 0, 0];
    if (info.singlePictureHeaderFlag) {
      assign(r, 'seq_enabled_motion_modes[ i ]', 0, 'single_picture_header_flag');
      assign(r, 'enable_six_param_warp_delta', 0);
      assign(r, 'enable_masked_compound', 0);
      assign(r, 'enable_ref_frame_mvs', 0);
      assign(r, 'reduced_ref_frame_mvs_mode', 0);
      assign(r, 'OrderHintBits', 0);
      assign(r, 'enable_opfl_refine', 0, 'REFINE_NONE');
      info.orderHintBits = 0;
      info.enableRefFrameMvs = 0;
      info.enableOpflRefine = 0;
      r.f('enable_refmvbank', 1);
      var disableDrl = r.f('disable_drl_reorder', 1);
      if (!disableDrl) {
        r.cond('!disable_drl_reorder');
        r.f('constrain_drl_reorder', 1);
        r.endBlock();
      }
      ns(r, 'seq_max_bvp_drl_bits_minus_1', MAX_REF_BV_STACK_SIZE - 1);
      info.allowFrameMaxBvpDrlBits = r.f('allow_frame_max_bvp_drl_bits', 1);
      r.f('enable_bawp', 1);
      assign(r, 'NumRefFrames', 2);
      info.numRefFrames = 2;
      assign(r, 'long_term_frame_id_bits', 0);
      info.longTermFrameIdBits = 0;
    } else {
      var motionModeEnabled = 0;
      r.group('for( mode = INTERINTRA; mode < MOTION_MODES; mode++ ) {');
      r.depth++;
      for (var mode = 0; mode < MOTION_MODES; mode++) {
        var en = r.f('seq_enabled_motion_modes[' + mode + ']', 1);
        info.seqEnabledMotionModes[mode] = en;
        motionModeEnabled |= en;
      }
      r.endBlock();
      if (motionModeEnabled) {
        r.cond('motionModeEnabled');
        info.seqFrameMotionModesPresentFlag = r.f('seq_frame_motion_modes_present_flag', 1);
        r.endBlock();
      } else {
        info.seqFrameMotionModesPresentFlag = 0;
      }
      if (info.seqEnabledMotionModes[3]) {          /* DELTAWARP */
        r.cond('seq_enabled_motion_modes[ DELTAWARP ]');
        r.f('enable_six_param_warp_delta', 1);
        r.endBlock();
      }
      r.f('enable_masked_compound', 1);
      info.enableRefFrameMvs = r.f('enable_ref_frame_mvs', 1);
      if (info.enableRefFrameMvs) {
        r.cond('enable_ref_frame_mvs');
        r.f('reduced_ref_frame_mvs_mode', 1);
        r.endBlock();
      }
      info.orderHintBits = r.f('order_hint_bits_minus_1', 4) + 1;
      r.note('OrderHintBits = ' + info.orderHintBits);
      r.f('enable_refmvbank', 1);
      var disableDrl2 = r.f('disable_drl_reorder', 1);
      if (!disableDrl2) {
        r.cond('!disable_drl_reorder');
        r.f('constrain_drl_reorder', 1);
        r.endBlock();
      }
      info.explicitRefFrameMap = r.f('explicit_ref_frame_map', 1);
      info.explicitNumRefFrames = r.f('explicit_num_ref_frames', 1);
      if (info.explicitNumRefFrames) {
        r.cond('explicit_num_ref_frames');
        info.numRefFrames = r.f('num_ref_frames_minus_1', 4) + 1;
        r.note('NumRefFrames = ' + info.numRefFrames);
        r.endBlock();
      } else {
        info.numRefFrames = 8;
        assign(r, 'NumRefFrames', 8);
      }
      info.longTermFrameIdBits = r.f('long_term_frame_id_bits', 3);
      info.seqMaxDrlBitsMinus1 = ns(r, 'seq_max_drl_bits_minus_1', MAX_REF_MV_STACK_SIZE - 1);
      info.allowFrameMaxDrlBits = r.f('allow_frame_max_drl_bits', 1);
      info.seqMaxBvpDrlBitsMinus1 = ns(r, 'seq_max_bvp_drl_bits_minus_1',
                                       MAX_REF_BV_STACK_SIZE - 1);
      info.allowFrameMaxBvpDrlBits = r.f('allow_frame_max_bvp_drl_bits', 1);
      r.f('num_same_ref_compound', 2);
      info.enableTip = r.f('enable_tip', 1);
      if (info.enableTip) {
        r.cond('enable_tip');
        var disableTipOutput = r.f('disable_tip_output', 1);
        info.enableTipOutput = !disableTipOutput;
        info.enableTipHoleFill = r.f('enable_tip_hole_fill', 1);
        r.endBlock();
      } else {
        info.enableTipHoleFill = 0;
        info.enableTipOutput = 0;
      }
      r.f('enable_mv_traj', 1);
      r.f('enable_bawp', 1);
      r.f('enable_cwp', 1);
      r.f('enable_imp_msk_bld', 1);
      info.enableDfSubPu = r.f('enable_df_sub_pu', 1);
      if (info.enableTipOutput && info.enableDfSubPu) {
        r.cond('EnableTipOutput && enable_df_sub_pu');
        r.f('enable_tip_explicit_qp', 1);
        r.endBlock();
      }
      info.enableOpflRefine = r.f('enable_opfl_refine', 2);
      info.enableRefinemv = r.f('enable_refinemv', 1);
      if (info.enableTip && (info.enableOpflRefine !== 0 || info.enableRefinemv)) {
        r.cond('enable_tip && ( enable_opfl_refine != 0 || enable_refinemv )');
        info.enableTipRefinemv = r.f('enable_tip_refinemv', 1);
        r.endBlock();
      } else {
        info.enableTipRefinemv = 0;
      }
      info.enableBru = r.f('enable_bru', 1);
      r.f('enable_adaptive_mvd', 1);
      r.f('enable_mvd_sign_derive', 1);
      info.enableFlexMvres = r.f('enable_flex_mvres', 1);
      info.enableGlobalMotion = r.f('enable_global_motion', 1);
      info.enableShortRefreshFrameFlags = r.f('enable_short_refresh_frame_flags', 1);
    }
    r.endBlock();
  }

  function sequenceSccConfig(r, info) {
    r.group('sequence_scc_config( )');
    r.depth++;
    if (info.singlePictureHeaderFlag) {
      info.seqForceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS;
      info.seqForceIntegerMv = SELECT_INTEGER_MV;
      assign(r, 'seq_force_screen_content_tools', SELECT_SCREEN_CONTENT_TOOLS, 'SELECT');
      assign(r, 'seq_force_integer_mv', SELECT_INTEGER_MV, 'SELECT');
    } else {
      var chooseScc = r.f('seq_choose_screen_content_tools', 1);
      if (chooseScc) {
        r.cond('seq_choose_screen_content_tools');
        info.seqForceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS;
        assign(r, 'seq_force_screen_content_tools', SELECT_SCREEN_CONTENT_TOOLS, 'SELECT');
        r.endBlock();
      } else {
        info.seqForceScreenContentTools = r.f('seq_force_screen_content_tools', 1);
      }
      if (info.seqForceScreenContentTools > 0) {
        r.cond('seq_force_screen_content_tools > 0');
        var chooseMv = r.f('seq_choose_integer_mv', 1);
        if (chooseMv) {
          r.cond('seq_choose_integer_mv');
          info.seqForceIntegerMv = SELECT_INTEGER_MV;
          assign(r, 'seq_force_integer_mv', SELECT_INTEGER_MV, 'SELECT');
          r.endBlock();
        } else {
          info.seqForceIntegerMv = r.f('seq_force_integer_mv', 1);
        }
        r.endBlock();
      } else {
        info.seqForceIntegerMv = SELECT_INTEGER_MV;
      }
    }
    r.endBlock();
  }

  function sequenceTransformQuantEntropyConfig(r, info) {
    r.group('sequence_transform_quant_entropy_config( )');
    r.depth++;
    var enableFsc = r.f('enable_fsc', 1);
    if (enableFsc) {
      r.cond('enable_fsc');
      assign(r, 'enable_idtx_intra', 1);
      r.endBlock();
    } else {
      r.f('enable_idtx_intra', 1);
    }
    r.f('enable_intra_ist', 1);
    r.f('enable_inter_ist', 1);
    if (info.monochrome) {
      assign(r, 'enable_chroma_dctonly', 0, 'Monochrome');
    } else {
      r.f('enable_chroma_dctonly', 1);
    }
    if (!info.singlePictureHeaderFlag) {
      r.cond('!single_picture_header_flag');
      r.f('enable_inter_ddt', 1);
      r.endBlock();
    }
    r.f('reduced_tx_part_set', 1);
    if (info.monochrome) {
      assign(r, 'enable_cctx', 0, 'Monochrome');
    } else {
      r.f('enable_cctx', 1);
    }
    info.enableTcq = r.f('enable_tcq', 1);
    if (info.enableTcq && !info.singlePictureHeaderFlag) {
      r.cond('enable_tcq && !single_picture_header_flag');
      info.chooseTcqPerFrame = r.f('choose_tcq_per_frame', 1);
      r.endBlock();
    } else {
      info.chooseTcqPerFrame = 0;
    }
    if (info.enableTcq && !info.chooseTcqPerFrame) {
      assign(r, 'enable_parity_hiding', 0);
    } else {
      info.enableParityHiding = r.f('enable_parity_hiding', 1);
    }
    if (info.singlePictureHeaderFlag) {
      info.enableAvgCdf = 1;
      info.avgCdfType = 1;
      assign(r, 'enable_avg_cdf', 1);
      assign(r, 'avg_cdf_type', 1);
    } else {
      info.enableAvgCdf = r.f('enable_avg_cdf', 1);
      if (info.enableAvgCdf) {
        r.cond('enable_avg_cdf');
        info.avgCdfType = r.f('avg_cdf_type', 1);
        r.endBlock();
      }
    }
    if (info.monochrome) {
      info.separateUvDeltaQ = 0;
      assign(r, 'separate_uv_delta_q', 0, 'Monochrome');
    } else {
      info.separateUvDeltaQ = r.f('separate_uv_delta_q', 1);
    }
    info.baseYDcDeltaQ = 0;
    info.baseUvDcDeltaQ = 0;
    info.baseUvAcDeltaQ = 0;
    info.yDcDeltaQEnabled = 0;
    info.uvDcDeltaQEnabled = 0;
    info.uvAcDeltaQEnabled = 0;
    info.equalAcDcQ = r.f('equal_ac_dc_q', 1);
    if (!info.equalAcDcQ) {
      r.cond('!equal_ac_dc_q');
      var by = r.f('base_y_dc_delta_q', 5);
      info.baseYDcDeltaQ = -23 + by;
      info.yDcDeltaQEnabled = r.f('y_dc_delta_q_enabled', 1);
      r.endBlock();
    }
    if (!info.monochrome) {
      r.cond('!Monochrome');
      if (!info.equalAcDcQ) {
        r.cond('!equal_ac_dc_q');
        var bu = r.f('base_uv_dc_delta_q', 5);
        info.baseUvDcDeltaQ = -23 + bu;
        info.uvDcDeltaQEnabled = r.f('uv_dc_delta_q_enabled', 1);
        r.endBlock();
      }
      var ba = r.f('base_uv_ac_delta_q', 5);
      info.baseUvAcDeltaQ = -23 + ba;
      info.uvAcDeltaQEnabled = r.f('uv_ac_delta_q_enabled', 1);
      if (info.equalAcDcQ) info.baseUvDcDeltaQ = info.baseUvAcDeltaQ;
      r.endBlock();
    }
    r.endBlock();
  }

  function sequenceFilterConfig(r, info) {
    r.group('sequence_filter_config( )');
    r.depth++;
    r.f('disable_loopfilters_across_tiles', 1);
    info.enableCdef = r.f('enable_cdef', 1);
    info.enableGdf = r.f('enable_gdf', 1);
    if (info.enableGdf && getSeqSbSize(info) === 64) {
      r.cond('enable_gdf && get_seq_sb_size( ) == BLOCK_64X64');
      r.f('gdf_unit_matches_sb_size', 1);
      r.endBlock();
    }
    info.enableRestoration = r.f('enable_restoration', 1);
    if (info.enableRestoration) {
      r.cond('enable_restoration');
      r.f('lr_tools_disable[0][RESTORE_PC_WIENER]', 1);
      r.f('lr_tools_disable[0][RESTORE_WIENER_NONSEP]', 1);
      var uvPresent = r.f('lr_tools_uv_present', 1);
      if (uvPresent) {
        r.cond('lr_tools_uv_present');
        r.f('lr_tools_disable[1][RESTORE_WIENER_NONSEP]', 1);
        r.endBlock();
      }
      r.endBlock();
    }
    info.enableCcso = r.f('enable_ccso', 1);
    if (info.enableCcso) {
      r.cond('enable_ccso');
      r.f('ccso_unit_matches_sb_size', 1);
      r.endBlock();
    }
    if (info.singlePictureHeaderFlag) {
      assign(r, 'CdefOnSkipTxfm', 2, 'CDEF_ON_SKIP_TXFM_ADAPTIVE');
    } else {
      var alwaysOn = r.f('cdef_on_skip_txfm_always_on', 1);
      if (alwaysOn) {
        r.cond('cdef_on_skip_txfm_always_on');
        assign(r, 'CdefOnSkipTxfm', 1, 'CDEF_ON_SKIP_TXFM_ALWAYS_ON');
        r.endBlock();
      } else {
        r.f('cdef_on_skip_txfm_disabled', 1);
      }
    }
    info.dfParBitsMinus2 = r.f('df_par_bits_minus_2', 2);
    r.endBlock();
  }

  function getSeqSbSize(info) {
    if (info.use256) return 256;
    if (info.use128) return 128;
    return 64;
  }

  /** uniform_spacing( log2BlkSize, miSize, sbSize ) — boundaries and count. */
  function uniformSpacing(log2BlkSize, miSize, sbSize) {
    var info = sbInfo(sbSize);
    var sbCount = Math.ceil(miSize / info.wide);
    var blk = 1 << log2BlkSize;
    var count = Math.max(1, Math.ceil(sbCount / blk));
    var starts = [];
    for (var i = 0; i < count; i++) starts.push(Math.floor(i * sbCount / count));
    starts.push(sbCount);
    return { starts: starts, count: count };
  }

  /**
   * tile_params( frameWidth, frameHeight, uniformSbSize, sbSize, isBridge )
   * Returns the tile grid; also drives the bits that are read.
   */
  function tileParams(r, frameWidth, frameHeight, uniformSbSize, sbSize, isBridge, info) {
    r.group('tile_params( frameWidth = ' + frameWidth + ', frameHeight = ' + frameHeight +
            ', uniformSbSize = ' + uniformSbSize + ', sbSize = ' + sbSize +
            ', isBridge = ' + (isBridge ? 1 : 0) + ' )');
    r.depth++;
    var miCols = 2 * ((frameWidth + 7) >> 3);
    var miRows = 2 * ((frameHeight + 7) >> 3);
    var sb = sbInfo(sbSize);
    var sbCols = (miCols + sb.wide - 1) >> sb.log2;
    var sbRows = (miRows + sb.wide - 1) >> sb.log2;
    var maxTileWidthSb, maxTileAreaSb;
    if (info.seqLevelIdx !== 31) {
      maxTileWidthSb = (scaleAt(TILE_WIDTH_SCALE, info.seqTier, info.seqLevelIdx) * MAX_TILE_WIDTH) >>
                       (sb.log2 + 4);
      maxTileAreaSb = (scaleAt(TILE_AREA_SCALE, info.seqTier, info.seqLevelIdx) * MAX_TILE_AREA) >>
                      (2 * (sb.log2 + 2) + 2);
    } else {
      maxTileWidthSb = sbCols;
      maxTileAreaSb = sbCols * sbRows;
    }
    var minLog2TileCols = tileLog2(maxTileWidthSb, sbCols);
    var maxLog2TileCols = tileLog2(1, Math.min(sbCols, MAX_TILE_COLS));
    var maxLog2TileRows = tileLog2(1, Math.min(sbRows, MAX_TILE_ROWS));
    var minLog2Tiles = Math.max(minLog2TileCols, tileLog2(maxTileAreaSb, sbRows * sbCols));

    var uniform = 1;
    if (!isBridge) uniform = r.f('uniform_tile_spacing_flag', 1);
    var tileCols = 1, tileRows = 1, tileColsLog2 = 0, tileRowsLog2 = 0;
    var sbColStarts = [0], sbRowStarts = [0], sbShift2 = sbInfo(uniformSbSize).log2;

    if (uniform) {
      tileColsLog2 = minLog2TileCols;
      if (!isBridge) {
        r.group('while ( tileColsLog2 < maxLog2TileCols ) {');
        r.depth++;
        while (tileColsLog2 < maxLog2TileCols) {
          if (!r.f('increment_tile_cols_log2', 1)) break;
          tileColsLog2++;
        }
        r.endBlock();
      }
      var usC = uniformSpacing(tileColsLog2, miCols, uniformSbSize);
      sbColStarts = usC.starts;
      tileCols = usC.count;
      tileColsLog2 = tileLog2(1, tileCols);
      var minLog2TileRows = Math.max(minLog2Tiles - tileColsLog2, 0);
      tileRowsLog2 = minLog2TileRows;
      if (!isBridge) {
        r.group('while ( tileRowsLog2 < maxLog2TileRows ) {');
        r.depth++;
        while (tileRowsLog2 < maxLog2TileRows) {
          if (!r.f('increment_tile_rows_log2', 1)) break;
          tileRowsLog2++;
        }
        r.endBlock();
      }
      var usR = uniformSpacing(tileRowsLog2, miRows, uniformSbSize);
      sbRowStarts = usR.starts;
      tileRows = usR.count;
    } else {
      var widestTileSb = 1, startSb = 0, i;
      r.group('for( i = 0; startSb < sbCols; i++ ) {');
      r.depth++;
      for (i = 0; startSb < sbCols && i < MAX_TILE_COLS; i++) {
        sbColStarts[i] = startSb;
        var n = Math.min(sbCols - startSb, maxTileWidthSb);
        var widthMinus1 = ns(r, 'width_in_sbs_minus_1', n);
        var sizeSb = widthMinus1 + 1;
        if (sizeSb > widestTileSb) widestTileSb = sizeSb;
        startSb += sizeSb;
      }
      r.endBlock();
      tileCols = i;
      tileColsLog2 = tileLog2(1, tileCols);
      var maxTileAreaSb2 = minLog2Tiles > 0
        ? (sbRows * sbCols) >> (minLog2Tiles + 1) : sbRows * sbCols;
      var maxTileHeightSb = Math.max(Math.floor(maxTileAreaSb2 / widestTileSb), 1);
      startSb = 0;
      r.group('for( i = 0; startSb < sbRows; i++ ) {');
      r.depth++;
      for (i = 0; startSb < sbRows && i < MAX_TILE_ROWS; i++) {
        sbRowStarts[i] = startSb;
        var maxHeight = Math.min(sbRows - startSb, maxTileHeightSb);
        var heightMinus1 = ns(r, 'height_in_sbs_minus_1', maxHeight);
        var sizeH = heightMinus1 + 1;
        startSb += sizeH;
      }
      r.endBlock();
      tileRows = i;
    }
    tileRowsLog2 = tileLog2(1, tileRows);
    sbColStarts.push(sbCols);
    sbRowStarts.push(sbRows);
    r.endBlock();
    return {
      sbRows: sbRows, sbCols: sbCols, tileRows: tileRows, tileRowsLog2: tileRowsLog2,
      tileCols: tileCols, tileColsLog2: tileColsLog2, uniform: uniform,
      sbShift: sbShift2, sbRowStarts: sbRowStarts, sbColStarts: sbColStarts
    };
  }

  function sequenceTileConfig(r, info) {
    r.group('sequence_tile_config( )');
    r.depth++;
    info.seqTileInfoPresentFlag = r.f('seq_tile_info_present_flag', 1);
    if (info.seqTileInfoPresentFlag) {
      r.cond('seq_tile_info_present_flag');
      info.allowTileInfoChange = r.f('allow_tile_info_change', 1);
      var seqSbSize = getSeqSbSize(info);
      info.seqSbSize = seqSbSize;
      var tp = tileParams(r, info.width, info.height, seqSbSize, seqSbSize, 0, info);
      info.seqSbRows = tp.sbRows;
      info.seqSbCols = tp.sbCols;
      info.seqTileRows = tp.tileRows;
      info.seqTileCols = tp.tileCols;
      info.seqTileRowsLog2 = tp.tileRowsLog2;
      info.seqTileColsLog2 = tp.tileColsLog2;
      info.seqUniformTileSpacingFlag = tp.uniform;
      info.seqSbShift = tp.sbShift;
      r.endBlock();
    } else {
      info.seqUniformTileSpacingFlag = 1;
      info.seqSbSize = getSeqSbSize(info);
    }
    r.endBlock();
  }

  function parseSequenceHeader(data, start, end, base) {
    var len = Math.max(0, end - start);
    var r = new LSB(data, { offset: start, length: len, base: base == null ? start : base });
    var info = {};
    var ok = false;
    try {
      r.depth++;
      r.group('sequence_header_obu( )');
      info.seqHeaderId = uvlc(r, 'seq_header_id');
      info.seqProfileIdc = r.f('seq_profile_idc', 5);
      r.note('profile ' + info.seqProfileIdc);
      info.singlePictureHeaderFlag = r.f('single_picture_header_flag', 1);
      info.seqLevelIdx = r.f('seq_level_idx', 5);
      r.note('level ' + info.seqLevelIdx);
      info.seqTier = 0;
      if (info.seqLevelIdx > 3 && !info.singlePictureHeaderFlag) {
        r.cond('seq_level_idx > 3 && !single_picture_header_flag');
        info.seqTier = r.f('seq_tier', 1);
        r.endBlock();
      }
      info.chromaFormatIdc = uvlc(r, 'chroma_format_idc');
      info.bitDepthIdc = uvlc(r, 'bit_depth_idc');
      setChromaFormatAndBitDepth(r, info);
      r.note(info.monochrome ? 'monochrome' : chromaName(info.chromaFormatIdc) +
             ', ' + info.bitDepth + '-bit');

      if (info.singlePictureHeaderFlag) {
        info.seqLcrId = 0;
        info.stillPicture = 1;
        info.maxTlayerId = 0;
        info.maxMlayerId = 0;
        info.monotonicOutputOrderFlag = 1;
        assign(r, 'seq_lcr_id', 0, 'single_picture_header_flag');
        assign(r, 'still_picture', 1);
        assign(r, 'max_tlayer_id', 0);
        assign(r, 'max_mlayer_id', 0);
      } else {
        r.cond('!single_picture_header_flag');
        info.seqLcrId = r.f('seq_lcr_id', 3);
        info.stillPicture = r.f('still_picture', 1);
        info.maxTlayerId = r.f('max_tlayer_id', 2);
        info.maxMlayerId = r.f('max_mlayer_id', 3);
        if (info.maxMlayerId > 0) {
          r.cond('max_mlayer_id > 0');
          var n = ceilLog2(info.maxMlayerId + 1);
          r.f('seq_max_mlayer_cnt_minus_1', n);
          r.endBlock();
        }
        info.monotonicOutputOrderFlag = r.f('monotonic_output_order_flag', 1);
        r.endBlock();
      }

      info.frameWidthBitsMinus1 = r.f('frame_width_bits_minus_1', 4);
      info.frameHeightBitsMinus1 = r.f('frame_height_bits_minus_1', 4);
      info.width = r.f('max_frame_width_minus_1', info.frameWidthBitsMinus1 + 1) + 1;
      info.height = r.f('max_frame_height_minus_1', info.frameHeightBitsMinus1 + 1) + 1;
      r.note(info.width + ' x ' + info.height);

      info.seqCroppingWindowPresentFlag = r.f('seq_cropping_window_present_flag', 1);
      if (info.seqCroppingWindowPresentFlag) {
        r.cond('seq_cropping_window_present_flag');
        uvlc(r, 'seq_cropping_win_left_offset');
        uvlc(r, 'seq_cropping_win_right_offset');
        uvlc(r, 'seq_cropping_win_top_offset');
        uvlc(r, 'seq_cropping_win_bottom_offset');
        r.endBlock();
      }

      if (info.singlePictureHeaderFlag) {
        assign(r, 'decoder_model_info_present_flag', 0);
      } else {
        r.cond('!single_picture_header_flag');
        var delayPresent = r.f('seq_initial_display_delay_present_flag', 1);
        if (delayPresent) {
          r.cond('seq_initial_display_delay_present_flag');
          r.f('seq_initial_display_delay_minus_1', 4);
          r.endBlock();
        }
        var dmPresent = r.f('decoder_model_info_present_flag', 1);
        if (dmPresent) {
          r.cond('decoder_model_info_present_flag');
          r.f('num_units_in_decoding_tick', 32);
          var dmiPresent = r.f('seq_decoder_model_info_present_flag', 1);
          if (dmiPresent) {
            r.cond('seq_decoder_model_info_present_flag');
            seqDecoderModelInfo(r);
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }

      {
        if (info.maxMlayerId > 0) {
          r.cond('max_mlayer_id > 0');
          var mlDep = r.f('mlayer_dependency_present_flag', 1);
          if (mlDep) {
            r.cond('mlayer_dependency_present_flag');
            r.group('for( currLayer = 1; currLayer <= max_mlayer_id; currLayer++ ) {');
            r.depth++;
            for (var cl = 1; cl <= info.maxMlayerId; cl++) {
              r.group('for( refLayer = currLayer; refLayer >= 0; refLayer-- ) {');
              r.depth++;
              for (var rl = cl; rl >= 0; rl--) r.f('mlayer_dependency_map[' + cl + '][' + rl + ']', 1);
              r.endBlock();
            }
            r.endBlock();
            r.endBlock();
          }
          r.endBlock();
        }
        if (info.maxTlayerId > 0) {
          r.cond('max_tlayer_id > 0');
          var tlDep = r.f('tlayer_dependency_present_flag', 1);
          if (tlDep) {
            r.cond('tlayer_dependency_present_flag');
            var multiTl = 0;
            if (info.maxMlayerId > 0) {
              r.cond('max_mlayer_id > 0');
              multiTl = r.f('multi_tlayer_dependency_map_present_flag', 1);
              r.endBlock();
            }
            r.group('for( mLayer = 0; mLayer <= max_mlayer_id; mLayer++ ) {');
            r.depth++;
            for (var ml = 0; ml <= info.maxMlayerId; ml++) {
              r.group('for( currTLayer = 1; currTLayer <= max_tlayer_id; currTLayer++ ) {');
              r.depth++;
              for (var ct = 1; ct <= info.maxTlayerId; ct++) {
                r.group('for( refTLayer = currTLayer; refTLayer >= 0; refTLayer-- ) {');
                r.depth++;
                for (var rt = ct; rt >= 0; rt--) {
                  if (!(multiTl > 0 || ml === 0)) continue;
                  r.f('tlayer_dependency_map[' + ml + '][' + ct + '][' + rt + ']', 1);
                }
                r.endBlock();
              }
              r.endBlock();
            }
            r.endBlock();
            r.endBlock();
          }
          r.endBlock();
        }
      }

      sequencePartitionConfig(r, info);
      sequenceSegmentConfig(r, info);
      sequenceIntraConfig(r, info);
      sequenceInterConfig(r, info);
      sequenceSccConfig(r, info);
      sequenceTransformQuantEntropyConfig(r, info);
      sequenceFilterConfig(r, info);
      sequenceTileConfig(r, info);
      r.f('film_grain_params_present', 1);
      ok = true;
    } catch (e) {
      info.error = String(e && e.message || e);
    }
    if (r.depth > 0) r.endBlock();
    var sub = 'header ' + (info.seqHeaderId != null ? info.seqHeaderId : '?') +
              ', profile ' + (info.seqProfileIdc != null ? info.seqProfileIdc : '?') +
              (info.width ? ', ' + info.width + 'x' + info.height : '') +
              (info.bitDepth ? ', ' + info.bitDepth + '-bit' : '');
    if (!ok) sub += ' — parse stopped early';
    return { rows: r.rows, info: info, tables: [syn('sequence_header_obu( )', sub, r.rows)] };
  }

  function chromaName(cf) {
    return cf === CHROMA_400 ? '4:0:0' : cf === CHROMA_420 ? '4:2:0'
         : cf === CHROMA_422 ? '4:2:2' : cf === CHROMA_444 ? '4:4:4' : ('chroma ' + cf);
  }

  /* --------------------------------------------------------- frame header */

  function readDeltaQ(r, suffix) {
    r.group('read_delta_q( )');
    r.depth++;
    var coded = r.f('delta_coded', 1);
    var v = 0;
    if (coded) {
      r.cond('delta_coded');
      v = su(r, 'delta_q_' + suffix, 7);
      r.endBlock();
    }
    r.endBlock();
    return v;
  }

  function frameSize(r, ctx, info, overrideFlag) {
    r.group('frame_size( )');
    r.depth++;
    if (overrideFlag) {
      r.cond('frame_size_override_flag');
      info.width = r.f('frame_width_minus_1', ctx.frameWidthBitsMinus1 + 1) + 1;
      info.height = r.f('frame_height_minus_1', ctx.frameHeightBitsMinus1 + 1) + 1;
      r.note(info.width + ' x ' + info.height);
      r.endBlock();
    } else {
      info.width = ctx.width || 0;
      info.height = ctx.height || 0;
      assign(r, 'FrameWidth', info.width, 'mfh_frame_width_minus_1[ cur_mfh_id ] + 1');
      assign(r, 'FrameHeight', info.height, 'mfh_frame_height_minus_1[ cur_mfh_id ] + 1');
    }
    r.endBlock();
  }

  function screenContentParams(r, ctx) {
    r.group('screen_content_params( )');
    r.depth++;
    var allow, forceInteger = 0;
    if (ctx.seqForceScreenContentTools === SELECT_SCREEN_CONTENT_TOOLS) {
      r.cond('seq_force_screen_content_tools == SELECT_SCREEN_CONTENT_TOOLS');
      allow = r.f('allow_screen_content_tools', 1);
      r.endBlock();
    } else {
      allow = ctx.seqForceScreenContentTools;
      assign(r, 'allow_screen_content_tools', allow);
    }
    if (allow) {
      r.cond('allow_screen_content_tools');
      if (ctx.seqForceIntegerMv === SELECT_INTEGER_MV) {
        r.cond('seq_force_integer_mv == SELECT_INTEGER_MV');
        forceInteger = r.f('force_integer_mv', 1);
        r.endBlock();
      } else {
        forceInteger = ctx.seqForceIntegerMv;
        assign(r, 'force_integer_mv', forceInteger);
      }
      r.endBlock();
    }
    r.endBlock();
    return forceInteger;
  }

  function intrabcParams(r, ctx, frameIsIntra) {
    r.group('intrabc_params( )');
    r.depth++;
    var allow = r.f('allow_intrabc', 1);
    if (allow) {
      r.cond('allow_intrabc');
      if (frameIsIntra) {
        r.cond('FrameIsIntra');
        var global = r.f('allow_global_intrabc', 1);
        if (global) {
          r.cond('allow_global_intrabc');
          r.f('allow_local_intrabc', 1);
          r.endBlock();
        }
        r.endBlock();
      }
      if (ctx.allowFrameMaxBvpDrlBits) {
        r.cond('allow_frame_max_bvp_drl_bits');
        var change = r.f('change_bvp_drl', 1);
        if (change) {
          r.cond('change_bvp_drl');
          ns(r, 'max_bvp_drl_bits_minus_1', 2);
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
    }
    r.endBlock();
  }

  function readInterpolationFilter(r) {
    r.group('read_interpolation_filter( )');
    r.depth++;
    var switchable = r.f('is_filter_switchable', 1);
    if (switchable) {
      assign(r, 'interpolation_filter', 4, 'SWITCHABLE');
    } else {
      r.cond('!is_filter_switchable');
      r.f('interpolation_filter', 2);
      r.endBlock();
    }
    r.endBlock();
  }

  function quantizationParams(r, ctx, info) {
    r.group('quantization_params( )');
    r.depth++;
    var n = ctx.bitDepth === 8 ? 8 : 9;
    info.baseQIdx = r.f('base_q_idx', n);
    if (ctx.yDcDeltaQEnabled) {
      r.cond('TipFrameMode != TIP_FRAME_AS_OUTPUT && y_dc_delta_q_enabled');
      info.deltaQYDc = readDeltaQ(r, 'y');
      r.endBlock();
    }
    if (ctx.numPlanes > 1 &&
        (ctx.uvAcDeltaQEnabled || ctx.uvDcDeltaQEnabled)) {
      r.cond('NumPlanes > 1 && ( uv_ac_delta_q_enabled || uv_dc_delta_q_enabled )');
      var diffUv = 0;
      if (ctx.separateUvDeltaQ) {
        diffUv = r.f('diff_uv_delta', 1);
      } else {
        assign(r, 'diff_uv_delta', 0);
      }
      if (ctx.uvDcDeltaQEnabled) {
        r.cond('TipFrameMode != TIP_FRAME_AS_OUTPUT && uv_dc_delta_q_enabled');
        info.deltaQUDc = readDeltaQ(r, 'uv_dc');
        r.endBlock();
      }
      if (ctx.uvAcDeltaQEnabled) {
        r.cond('uv_ac_delta_q_enabled');
        info.deltaQUAc = readDeltaQ(r, 'uv_ac');
        r.endBlock();
      }
      if (ctx.equalAcDcQ) info.deltaQUDc = info.deltaQUAc;
      if (diffUv) {
        r.cond('diff_uv_delta');
        if (ctx.uvDcDeltaQEnabled) {
          r.cond('TipFrameMode != TIP_FRAME_AS_OUTPUT && uv_dc_delta_q_enabled');
          info.deltaQVDc = readDeltaQ(r, 'uv_dc_v');
          r.endBlock();
        }
        if (ctx.uvAcDeltaQEnabled) {
          r.cond('uv_ac_delta_q_enabled');
          info.deltaQVAc = readDeltaQ(r, 'uv_ac_v');
          r.endBlock();
        }
        r.endBlock();
      } else {
        info.deltaQVDc = info.deltaQUDc;
        info.deltaQVAc = info.deltaQUAc;
      }
      r.endBlock();
    }
    r.endBlock();
  }

  function setupQmParams(r, ctx, segmentationEnabled) {
    r.group('setup_qm_params( )');
    r.depth++;
    var usingQm = r.f('using_qmatrix', 1);
    if (usingQm) {
      r.cond('using_qmatrix');
      var qmNumMinus1 = 0;
      if (segmentationEnabled) {
        r.cond('segmentation_enabled');
        qmNumMinus1 = r.f('pic_qm_num_minus_1', 2);
        r.endBlock();
      }
      var qmNum = qmNumMinus1 + 1;
      r.group('for( i = 0; i < qmNum; i++ ) {');
      r.depth++;
      for (var i = 0; i < qmNum; i++) {
        r.f('qm_y[' + i + ']', 4);
        if (ctx.numPlanes > 1) {
          var same = r.f('qm_uv_same_as_y', 1);
          if (!same) {
            r.cond('!qm_uv_same_as_y');
            r.f('qm_u[' + i + ']', 4);
            if (ctx.separateUvDeltaQ) r.f('qm_v[' + i + ']', 4);
            r.endBlock();
          }
        }
      }
      r.endBlock();
      r.endBlock();
    }
    r.endBlock();
  }

  function segmentationParams(r, ctx, frameType, derivedPrimaryRefFrame) {
    r.group('segmentation_params( )');
    r.depth++;
    var enabled = r.f('segmentation_enabled', 1);
    var result = enabled;
    if (enabled) {
      r.cond('segmentation_enabled == 1');
      var haveSegParams = 0, allowChange = 0;
      if (ctx.seqSegInfoPresentFlag) {
        haveSegParams = 1;
        allowChange = ctx.seqAllowSegInfoChange;
      }
      var reuse = 0;
      if (allowChange) {
        r.cond('allowChange');
        reuse = r.f('reuse_seg_info', 1);
        r.endBlock();
      } else {
        reuse = haveSegParams;
      }
      if (!reuse) segInfo(r, ctx.maxSegments || 8);
      else assign(r, 'seg_info', 'reused', 'sequence header segmentation');
      if (derivedPrimaryRefFrame === PRIMARY_REF_NONE) {
        assign(r, 'segmentation_update_map', 1);
      } else {
        var updateMap = r.f('segmentation_update_map', 1);
        if (updateMap === 1 && frameType !== 'SWITCH_FRAME') {
          r.cond('segmentation_update_map == 1 && FrameType != SWITCH_FRAME');
          r.f('segmentation_temporal_update', 1);
          r.endBlock();
        }
      }
      r.endBlock();
    }
    r.endBlock();
    return result;
  }

  function deltaQParams(r, baseQIdx) {
    r.group('delta_q_params( )');
    r.depth++;
    var present = 0;
    if (baseQIdx > 0) {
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

  function tileInfo(r, ctx, info) {
    r.group('tile_info( )');
    r.depth++;
    var sb = sbInfo(ctx.sbSize);
    var miCols = 2 * (((info.width || ctx.width || 0) + 7) >> 3);
    var miRows = 2 * (((info.height || ctx.height || 0) + 7) >> 3);
    var sbCols = (miCols + sb.wide - 1) >> sb.log2;
    var sbRows = (miRows + sb.wide - 1) >> sb.log2;
    var haveTileParams = ctx.seqTileInfoPresentFlag;
    var eligible = false;
    if (haveTileParams) {
      if (ctx.seqUniformTileSpacingFlag) {
        eligible = uniformEligible(ctx.seqTileRowsLog2, sbRows) &&
                   uniformEligible(ctx.seqTileColsLog2, sbCols);
      } else {
        eligible = ctx.seqSbCols === sbCols && ctx.seqSbRows === sbRows;
      }
    }
    var reuse = 0;
    if (haveTileParams && eligible) {
      if (ctx.allowTileInfoChange) {
        r.cond('allow_tile_info_change');
        reuse = r.f('reuse_tile_info', 1);
        r.endBlock();
      } else {
        reuse = 1;
      }
    }
    var tileCols, tileRows, tileRowsLog2, tileColsLog2;
    if (reuse) {
      tileCols = ctx.seqTileCols; tileRows = ctx.seqTileRows;
      tileColsLog2 = ctx.seqTileColsLog2; tileRowsLog2 = ctx.seqTileRowsLog2;
      assign(r, 'reuse_tile_params', 'sequence header tile grid');
    } else {
      var tp = tileParams(r, info.width || ctx.width || 0, info.height || ctx.height || 0,
                          ctx.seqSbSize, ctx.sbSize, 0, ctx);
      tileCols = tp.tileCols; tileRows = tp.tileRows;
      tileColsLog2 = tp.tileColsLog2; tileRowsLog2 = tp.tileRowsLog2;
    }
    info.tileCols = tileCols;
    info.tileRows = tileRows;
    if ((tileCols > 1 || tileRows > 1) && ctx.tipFrameMode !== TIP_FRAME_AS_OUTPUT) {
      r.cond('( TileCols > 1 || TileRows > 1 ) && !IsBridge && TipFrameMode != TIP_FRAME_AS_OUTPUT');
      if (!ctx.enableAvgCdf || !ctx.avgCdfType) {
        r.f('context_update_tile_id', tileRowsLog2 + tileColsLog2);
      }
      var tsb = r.f('tile_size_bytes_minus_1', 2);
      info.tileSizeBytes = tsb + 1;
      r.endBlock();
    }
    r.endBlock();
  }

  function parseFrameHeaderObu(data, start, end, base, ctx, obuType) {
    ctx = ctx || makeContext();
    var len = Math.max(0, end - start);
    var r = new LSB(data, { offset: start, length: len, base: base == null ? start : base });
    var info = {};
    try {
      r.depth++;
      r.group('frame_header_info( )');
      var keyFrame = obuType === 4 || obuType === 5;
      var isBridge = obuType === 19;
      var isTip = isTipObu(obuType);
      var isSef = isSefObu(obuType);

      var curMfhId = 0;
      if (!isBridge) {
        curMfhId = uvlc(r, 'cur_mfh_id');
      }
      info.curMfhId = curMfhId;
      if (curMfhId === 0) {
        info.seqHeaderIdInFrameHeader = uvlc(r, 'seq_header_id_in_frame_header');
        assign(r, 'mfh_deblocking_filter_update[ cur_mfh_id ]', 0);
      }

      var frameType, frameIsIntra, showExisting = false;
      var immediateOutput = 0, implicitOutput = 0;

      if (ctx.singlePictureHeaderFlag) {
        frameType = 'KEY_FRAME';
        frameIsIntra = true;
        immediateOutput = 1;
        assign(r, 'FrameType', 'KEY_FRAME', 'single_picture_header_flag');
      } else if (isSef) {
        showExisting = true;
        r.cond('ShowExistingFrame == 1');
        info.frameToShowMapIdx = r.f('frame_to_show_map_idx', ceilLog2(ctx.numRefFrames));
        var derive = r.f('derive_sef_order_hint', 1);
        if (!derive) {
          r.f('sef_order_hint', ctx.orderHintBits);
        }
        r.endBlock();
        frameType = 'SHOW_EXISTING_FRAME';
        frameIsIntra = false;
      } else {
        if (isBridge) {
          frameType = 'INTER_FRAME';
          assign(r, 'FrameType', 'INTER_FRAME', 'OBU_BRIDGE_FRAME');
        } else if (obuType === 10 || obuType === 21) {
          r.cond('obu_type == OBU_SWITCH || obu_type == OBU_RAS_FRAME');
          info.restrictedPredictionSwitch = r.f('restricted_prediction_switch', 1);
          r.endBlock();
          frameType = 'SWITCH_FRAME';
        } else if (isTip) {
          frameType = 'INTER_FRAME';
        } else if (keyFrame) {
          frameType = 'KEY_FRAME';
        } else {
          var inter = r.f('frame_is_inter', 1);
          frameType = inter ? 'INTER_FRAME' : 'INTRA_ONLY_FRAME';
        }
        frameIsIntra = frameType === 'INTRA_ONLY_FRAME' || frameType === 'KEY_FRAME';
        info.frameType = frameType;
        info.isKey = frameType === 'KEY_FRAME';
        r.note(frameType);

        if (frameType === 'KEY_FRAME' && ctx.longTermFrameIdBits > 0) {
          r.cond('FrameType == KEY_FRAME');
          r.f('long_term_id_plus1', ctx.longTermFrameIdBits);
          r.endBlock();
        }
        if ((obuType === 21 || obuType === 5) && ctx.longTermFrameIdBits !== 0) {
          r.cond('( obu_type == OBU_RAS_FRAME || obu_type == OBU_OPEN_LOOP_KEY ) && ' +
                 'long_term_frame_id_bits != 0');
          var numKeyRef = r.f('num_key_ref_frames', 3);
          r.group('for( i = 0; i < num_key_ref_frames; i++ ) {');
          r.depth++;
          for (var i = 0; i < numKeyRef; i++) {
            r.f('ref_long_term_id[' + i + ']', ctx.longTermFrameIdBits);
          }
          r.endBlock();
          r.endBlock();
        }
        if (!isBridge && obuType !== 5) {
          immediateOutput = r.f('immediate_output_frame', 1);
        }
        if (!(isBridge || immediateOutput || ctx.monotonicOutputOrderFlag)) {
          r.cond('!IsBridge && !immediate_output_frame && !monotonic_output_order_flag');
          implicitOutput = r.f('implicit_output_frame', 1);
          r.endBlock();
        }
      }

      var frameSizeOverride = 0, primaryRefFrame = PRIMARY_REF_NONE;
      if (!isBridge && !showExisting) {
        if (frameType === 'SWITCH_FRAME') {
          frameSizeOverride = 1;
        } else if (ctx.singlePictureHeaderFlag) {
          frameSizeOverride = 0;
        } else {
          frameSizeOverride = r.f('frame_size_override_flag', 1);
        }
        info.orderHint = r.f('order_hint', ctx.orderHintBits);
        if (frameIsIntra || frameType === 'SWITCH_FRAME') {
          primaryRefFrame = PRIMARY_REF_NONE;
        } else {
          r.cond('!FrameIsIntra && FrameType != SWITCH_FRAME');
          var sigPrimary = r.f('signal_primary_ref_frame', 1);
          if (!isTip) r.f('disable_cross_frame_cdf_init', 1);
          if (sigPrimary) {
            r.cond('signal_primary_ref_frame');
            primaryRefFrame = r.f('primary_ref_frame', 3);
            r.endBlock();
          }
          r.endBlock();
        }
      }
      info.primaryRefFrame = primaryRefFrame;
      info.frameIsIntra = frameIsIntra;

      /* refresh_frame_flags */
      if (!showExisting) {
        if (frameType === 'KEY_FRAME') {
          if (obuType === 4 && ctx.maxMlayerId === 0) {
            info.refreshFrameFlags = (1 << ctx.numRefFrames) - 1;
            assign(r, 'refresh_frame_flags', 'allFrames');
          } else if (ctx.enableShortRefreshFrameFlags) {
            r.cond('enable_short_refresh_frame_flags');
            info.refreshFrameFlags = 1 << r.f('frame_to_refresh', ceilLog2(ctx.numRefFrames));
            r.endBlock();
          } else {
            info.refreshFrameFlags = r.f('refresh_frame_flags', ctx.numRefFrames);
          }
        } else if (isBridge) {
          assign(r, 'refresh_frame_flags', 'bridge ref');
        } else if (obuType === 21 && ctx.maxMlayerId === 0) {
          info.refreshFrameFlags = 0;
          assign(r, 'refresh_frame_flags', 'computed from RefValid');
        } else if (frameType === 'SWITCH_FRAME') {
          info.refreshFrameFlags = r.f('refresh_frame_flags', ctx.numRefFrames);
        } else if (ctx.enableShortRefreshFrameFlags) {
          r.cond('enable_short_refresh_frame_flags');
          var hasFlags = r.f('has_refresh_frame_flags', 1);
          if (hasFlags) {
            r.cond('has_refresh_frame_flags');
            info.refreshFrameFlags = 1 << r.f('frame_to_refresh', ceilLog2(ctx.numRefFrames));
            r.endBlock();
          } else {
            info.refreshFrameFlags = 0;
          }
          r.endBlock();
        } else {
          info.refreshFrameFlags = r.f('refresh_frame_flags', ctx.numRefFrames);
        }
      }

      if (showExisting) {
        r.note('ShowExistingFrame — reference frame is re-output, no further header syntax');
      } else if (frameIsIntra) {
        frameSize(r, ctx, info, frameSizeOverride);
        screenContentParams(r, ctx);
        intrabcParams(r, ctx, frameIsIntra);
        var derivedPrimary = primaryRefFrame < PRIMARY_REF_NONE ? primaryRefFrame : PRIMARY_REF_NONE;
        tileInfo(r, ctx, info);
        quantizationParams(r, ctx, info);
        /* segmentation_params is self-contained; parse it after quant params. */
        var segEnabled = segmentationParams(r, ctx, frameType, derivedPrimary);
        info.segmentationEnabled = segEnabled === 1;
        setupQmParams(r, ctx, segEnabled);
        deltaQParams(r, info.baseQIdx || 0);
        r.note('remaining intra frame header (loop filters, tx mode, global motion) ' +
               'depends on decode state');
      } else {
        var explicitMap;
        if (frameType === 'SWITCH_FRAME' || isBridge) {
          explicitMap = 1;
        } else if (ctx.explicitRefFrameMap) {
          r.cond('explicit_ref_frame_map');
          explicitMap = r.f('frame_explicit_ref_frame_map', 1);
          r.endBlock();
        } else {
          explicitMap = 0;
        }
        var numTotalRefs;
        if (isBridge) {
          numTotalRefs = 1;
          assign(r, 'NumTotalRefs', 1, 'OBU_BRIDGE_FRAME');
        } else if (explicitMap) {
          r.cond('explicitRefFrameMap');
          numTotalRefs = r.f('num_total_refs', 3);
          r.endBlock();
        } else {
          numTotalRefs = REFS_PER_FRAME;
          assign(r, 'NumTotalRefs', numTotalRefs, 'reference frame selection');
        }
        info.numTotalRefs = numTotalRefs;
        if (explicitMap && !isBridge) {
          r.group('for( i = 0; i < NumTotalRefs; i++ ) {');
          r.depth++;
          for (var ri = 0; ri < numTotalRefs; ri++) {
            r.f('ref_frame_idx[' + ri + ']', ceilLog2(ctx.numRefFrames));
          }
          r.endBlock();
        }
        if (isBridge) {
          r.group('frame_size_with_bridge( )');
          r.depth++;
          r.f('bridge_frame_width_minus_1', ctx.frameWidthBitsMinus1 + 1);
          r.f('bridge_frame_height_minus_1', ctx.frameHeightBitsMinus1 + 1);
          r.endBlock();
        } else if (frameSizeOverride && frameType !== 'SWITCH_FRAME') {
          r.group('frame_size_with_refs( )');
          r.depth++;
          var found = 0;
          for (var fi = 0; fi < numTotalRefs; fi++) {
            found = r.f('found_ref', 1);
            if (found) break;
          }
          r.endBlock();
          if (!found) frameSize(r, ctx, info, frameSizeOverride);
        } else {
          frameSize(r, ctx, info, frameSizeOverride);
        }

        r.cond('TipFrameMode != TIP_FRAME_AS_OUTPUT && !bru_inactive && !IsBridge');
        var forceInteger = screenContentParams(r, ctx);
        intrabcParams(r, ctx, frameIsIntra);
        if (ctx.allowFrameMaxDrlBits) {
          r.cond('allow_frame_max_drl_bits');
          var changeDrl = r.f('change_drl', 1);
          if (changeDrl) {
            r.cond('change_drl');
            ns(r, 'max_drl_bits_minus_1', MAX_REF_MV_STACK_SIZE - 2);
            r.endBlock();
          }
          r.endBlock();
        }
        if (!forceInteger) {
          r.cond('!force_integer_mv');
          var qtr = r.f('use_qtr_precision_mv', 1);
          if (!qtr) {
            r.cond('!use_qtr_precision_mv');
            r.f('allow_high_precision_mv', 1);
            r.endBlock();
          }
          r.endBlock();
        } else {
          assign(r, 'FrameMvPrecision', 'MV_PRECISION_ONE_PEL', 'force_integer_mv');
        }
        readInterpolationFilter(r);
        if (ctx.seqFrameMotionModesPresentFlag) {
          r.group('for( mode = INTERINTRA; mode < MOTION_MODES; mode++ ) {');
          r.depth++;
          for (var m = 0; m < MOTION_MODES; m++) {
            if (ctx.seqEnabledMotionModes[m]) r.f('frame_enabled_motion_modes[' + m + ']', 1);
          }
          r.endBlock();
        }
        r.endBlock();

        var useRefMvs = 0;
        if (!(frameType === 'SWITCH_FRAME' || !ctx.enableRefFrameMvs || isBridge)) {
          r.cond('FrameType != SWITCH_FRAME && enable_ref_frame_mvs');
          useRefMvs = r.f('use_ref_frame_mvs', 1);
          r.endBlock();
        }
        info.useRefFrameMvs = useRefMvs;
        r.note('remaining inter frame header depends on decoded reference state');
      }

      r.endBlock();
    } catch (e) {
      info.error = String(e && e.message || e);
      if (r.depth > 0) r.endBlock();
    }
    var sub = (info.frameType || '') +
              (info.width ? ', ' + info.width + 'x' + info.height : '') +
              (info.error ? ' — parse stopped early' : '');
    return { rows: r.rows, info: info,
             tables: [syn('frame_header_info( )', sub, r.rows)] };
  }

  /* ------------------------------------------------- configuration record */

  /** AV2CodecConfigurationRecord — the ISOBMFF binding (av2C box). */
  function parseAv2C(br, end, base) {
    var start = br.pos;
    if (base == null) base = br.base + start;
    var rows = [];
    var info = {};
    if (start + 4 > end) {
      return { table: syn('AV2CodecConfigurationRecord', 'record too short', []), info: info };
    }
    var b0 = br.u8at(start), b1 = br.u8at(start + 1);
    var b2 = br.u8at(start + 2), b3 = br.u8at(start + 3);

    rows.push({ name: 'marker', syntax: 'f(1)', bits: 1, value: (b0 >> 7) & 1,
                note: 'must be 1', offset: base, depth: 0 });
    var version = b0 & 0x7f;
    rows.push({ name: 'version', syntax: 'f(7)', bits: 7, value: version,
                note: '', offset: base, depth: 0 });
    var profile = (b1 >> 5) & 7, level = b1 & 0x1f;
    info.seqProfile = profile;
    info.seqLevelIdx0 = level;
    rows.push({ name: 'seq_profile', syntax: 'f(3)', bits: 3, value: profile,
                note: '', offset: base + 1, depth: 0 });
    rows.push({ name: 'seq_level_idx_0', syntax: 'f(5)', bits: 5, value: level,
                note: '', offset: base + 1, depth: 0 });

    var tier = (b2 >> 7) & 1;
    var high = (b2 >> 6) & 1, twelve = (b2 >> 5) & 1, mono = (b2 >> 4) & 1;
    var subX = (b2 >> 3) & 1, subY = (b2 >> 2) & 1, csp = b2 & 3;
    var bitDepth = twelve ? 12 : (high ? 10 : 8);
    info.bitDepth = bitDepth;
    info.monochrome = !!mono;
    info.chromaSubsampling = mono ? '4:0:0 (monochrome)'
      : subX && subY ? '4:2:0' : subX && !subY ? '4:2:2' : !subX && !subY ? '4:4:4' : '4:4:0';

    rows.push({ name: 'seq_tier_0', syntax: 'f(1)', bits: 1, value: tier,
                note: tier ? 'High tier' : 'Main tier', offset: base + 2, depth: 0 });
    rows.push({ name: 'high_bitdepth', syntax: 'f(1)', bits: 1, value: high,
                note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'twelve_bit', syntax: 'f(1)', bits: 1, value: twelve,
                note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'monochrome', syntax: 'f(1)', bits: 1, value: mono,
                note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'chroma_subsampling_x', syntax: 'f(1)', bits: 1, value: subX,
                note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'chroma_subsampling_y', syntax: 'f(1)', bits: 1, value: subY,
                note: '', offset: base + 2, depth: 0 });
    rows.push({ name: 'chroma_sample_position', syntax: 'f(2)', bits: 2, value: csp,
                note: ['UNKNOWN', 'VERTICAL', 'COLOCATED', 'RESERVED'][csp],
                offset: base + 2, depth: 0 });

    rows.push({ name: 'reserved', syntax: 'f(3)', bits: 3, value: (b3 >> 5) & 7,
                note: '', offset: base + 3, depth: 0 });
    var delayPresent = (b3 >> 4) & 1;
    rows.push({ name: 'initial_presentation_delay_present', syntax: 'f(1)', bits: 1,
                value: delayPresent, note: '', offset: base + 3, depth: 0 });
    if (delayPresent) {
      rows.push({ name: 'initial_presentation_delay_minus_one', syntax: 'f(4)', bits: 4,
                  value: b3 & 0x0f, note: '', offset: base + 3, depth: 0 });
      info.initialPresentationDelay = (b3 & 0x0f) + 1;
    } else {
      rows.push({ name: 'reserved', syntax: 'f(4)', bits: 4, value: b3 & 0x0f,
                  note: '', offset: base + 3, depth: 0 });
    }
    var trailing = end - (start + 4);
    if (trailing > 0) {
      rows.push({ name: 'configOBUs', syntax: 'bytes(' + trailing + ')', bits: trailing * 8,
                  value: trailing + ' bytes', note: 'cached sequence header OBU(s)',
                  offset: base + 4, depth: 0 });
      info.configObuBytes = trailing;
      try {
        var obus = scanOBUs(br.u8, start + 4, end, 16);
        for (var i = 0; i < obus.length; i++) {
          if (obus[i].type === 1) {
            var seq = parseSequenceHeader(br.u8, obus[i].payloadStart, obus[i].payloadEnd,
                                          obus[i].payloadStart);
            if (seq.info.width) {
              info.width = seq.info.width;
              info.height = seq.info.height;
              info.bitDepth = info.bitDepth || seq.info.bitDepth;
              info.chromaSubsampling = info.chromaSubsampling || chromaName(seq.info.chromaFormatIdc);
            }
            break;
          }
        }
      } catch (e) { /* cached OBU is optional */ }
    }
    return {
      table: syn('AV2CodecConfigurationRecord',
        'profile ' + profile + ', level ' + level + ', ' + bitDepth + '-bit', rows),
      info: info
    };
  }

  /* --------------------------------------------------------------- driver */

  function makeContext() {
    return {
      codec: 'av2', width: null, height: null, bitDepth: 10,
      chromaFormatIdc: 0, monochrome: false, numPlanes: 3,
      singlePictureHeaderFlag: false, seqLevelIdx: 0, seqTier: 0,
      maxTlayerId: 0, maxMlayerId: 0,
      frameWidthBitsMinus1: 15, frameHeightBitsMinus1: 15,
      orderHintBits: 8, numRefFrames: 8, longTermFrameIdBits: 0,
      monotonicOutputOrderFlag: 0, enableShortRefreshFrameFlags: 0,
      enableRefFrameMvs: 0, enableTip: 0, enableTipHoleFill: 0,
      enableTipRefinemv: 0, enableRefinemv: 0, enableOpflRefine: 0,
      enableBru: 0, enableFlexMvres: 0, enableDfSubPu: 0,
      seqFrameMotionModesPresentFlag: 0, seqEnabledMotionModes: [0, 0, 0, 0, 0],
      explicitRefFrameMap: 0, explicitNumRefFrames: 0,
      seqForceScreenContentTools: SELECT_SCREEN_CONTENT_TOOLS,
      seqForceIntegerMv: SELECT_INTEGER_MV,
      seqTileInfoPresentFlag: 0, allowTileInfoChange: 0,
      seqUniformTileSpacingFlag: 1, seqSbSize: 64, sbSize: 64,
      seqTileRows: 1, seqTileCols: 1, seqTileRowsLog2: 0, seqTileColsLog2: 0,
      seqSbRows: 1, seqSbCols: 1,
      use256: 0, use128: 0,
      separateUvDeltaQ: 0, equalAcDcQ: 1,
      yDcDeltaQEnabled: 0, uvDcDeltaQEnabled: 0, uvAcDeltaQEnabled: 0,
      enableTcq: 0, enableParityHiding: 0, chooseTcqPerFrame: 0,
      enableAvgCdf: 0, avgCdfType: 0,
      baseYDcDeltaQ: 0, baseUvDcDeltaQ: 0, baseUvAcDeltaQ: 0,
      maxSegments: 8, seqSegInfoPresentFlag: 0, seqAllowSegInfoChange: 0,
      enableCdef: 0, enableGdf: 0, enableRestoration: 0, enableCcso: 0,
      dfParBitsMinus2: 0,
      seqMaxDrlBitsMinus1: 0, allowFrameMaxDrlBits: 0,
      seqMaxBvpDrlBitsMinus1: 0, allowFrameMaxBvpDrlBits: 0,
      tipFrameMode: TIP_FRAME_DISABLED
    };
  }

  function metadataShortRows(r, payloadSize) {
    r.depth++;
    r.group('metadata_short_obu( obuPayloadSize = ' + payloadSize + ' )');
    r.depth++;
    r.f('metadata_is_suffix', 1);
    var layerIdc = r.f('muh_layer_idc', 3);
    var cancel = r.f('muh_cancel_flag', 1);
    r.f('muh_persistence_idc', 3);
    uvlc(r, 'metadata_type');
    if (!cancel && layerIdc != null) {
      var left = r.bitsLeft();
      if (left > 0) r.note('metadata unit payload — ' + Math.floor(left / 8) + ' byte(s)');
    }
    r.endBlock();
    r.endBlock();
  }

  function analyzeOBUs(data, base) {
    base = base || 0;
    var obus = scanOBUs(data, 0, data.length, 4096);
    var tables = [];
    var info = { obuCount: obus.length, obuTypes: {} };
    var ctx = makeContext();

    obus.forEach(function (o, idx) {
      info.obuTypes[o.typeName] = (info.obuTypes[o.typeName] || 0) + 1;
      var header = obuHeaderRows(o, base);
      var payloadRows = [], sub = o.size + ' bytes';

      if (o.type === 1) {
        var seq = parseSequenceHeader(data, o.payloadStart, o.payloadEnd,
                                      base + o.payloadStart);
        payloadRows = seq.rows;
        applySeqInfo(ctx, seq.info);
        if (seq.info.seqProfileIdc != null) info.seqProfileIdc = seq.info.seqProfileIdc;
        if (seq.info.width) {
          info.width = seq.info.width;
          info.height = seq.info.height;
          info.bitDepth = seq.info.bitDepth;
          info.chromaFormat = chromaName(seq.info.chromaFormatIdc);
        }
        sub = 'profile ' + (seq.info.seqProfileIdc != null ? seq.info.seqProfileIdc : '?') +
              (seq.info.width ? ', ' + seq.info.width + 'x' + seq.info.height : '');
        tables.push(syn('sequence_header_obu( )', sub, header.concat(payloadRows)));
      } else if (isFrameObu(o.type)) {
        var fh = parseFrameHeaderObu(data, o.payloadStart, o.payloadEnd,
                                     base + o.payloadStart, ctx, o.type);
        payloadRows = fh.rows;
        if (fh.info.frameType) info.frameType = fh.info.frameType;
        if (fh.info.isKey != null) info.isKey = fh.info.isKey;
        if (fh.info.width) { info.width = fh.info.width; info.height = fh.info.height; }
        sub = (fh.info.frameType || '') + (fh.info.width ? ', ' + fh.info.width + 'x' + fh.info.height : '');
        tables.push(syn(o.typeName, sub, header.concat(payloadRows)));
      } else if (o.type === 2) {
        payloadRows = [
          { name: 'FirstPictureInTU', syntax: '=', bits: 0, value: 1,
            note: 'OBU_TEMPORAL_DELIMITER', offset: base + o.payloadStart, depth: 0 }
        ];
        tables.push(syn('temporal_delimiter_obu( )', o.typeName, header.concat(payloadRows)));
      } else if (o.type === 8) {
        var rr = new LSB(data, { offset: o.payloadStart, length: o.payloadEnd - o.payloadStart,
                                 base: base + o.payloadStart });
        try { metadataShortRows(rr, o.payloadEnd - o.payloadStart); } catch (e) { /* keep partial */ }
        tables.push(syn(o.typeName, o.size + ' bytes', header.concat(rr.rows)));
      } else if (o.type === 25) {
        payloadRows = [
          { name: 'obu_padding_length', syntax: '=', bits: 0, value: o.size,
            note: o.size + ' padding byte(s)', offset: base + o.payloadStart, depth: 0 }
        ];
        tables.push(syn('padding_obu( )', o.size + ' bytes', header.concat(payloadRows)));
      } else if (idx < 8) {
        tables.push(syn(o.typeName, sub, header));
      }

      if (idx >= 12) return;
    });

    if (!tables.length) {
      tables.push(syn('AV2 OBU stream', obus.length + ' OBU(s), none decodable', [
        { name: 'obu_count', syntax: '', bits: '', value: obus.length, note: '',
          offset: base, depth: 0 }
      ]));
    }
    return { tables: tables, info: info, ctx: ctx, obus: obus };
  }

  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    return analyzeOBUs(payload, spec.base || 0).tables;
  }

  function analyzeIVF(data) {
    var res = MA.readIvf(data, 'AV02');
    if (!res) return null;
    var ctx = makeContext();
    var tables = [syn('IVF / AV2 stream', res.info.width + 'x' + res.info.height, [
      { name: 'fourcc', syntax: 'L(4)', bits: 32, value: "'AV02'", note: '', offset: 8, depth: 0 },
      { name: 'width', syntax: 'L(2)', bits: 16, value: res.info.width, note: '', offset: 12, depth: 0 },
      { name: 'height', syntax: 'L(2)', bits: 16, value: res.info.height, note: '', offset: 14, depth: 0 },
      { name: 'frame_count', syntax: 'L(4)', bits: 32, value: res.info.frameCount, note: '', offset: 24, depth: 0 }
    ])];
    if (res.frames.length) {
      var f0 = res.frames[0];
      var first = analyzeOBUs(data.subarray(f0.offset, f0.offset + f0.size), f0.offset);
      tables = tables.concat(first.tables);
      Object.assign(res.info, {
        seqProfileIdc: first.info.seqProfileIdc, bitDepth: first.info.bitDepth,
        chromaFormat: first.info.chromaFormat
      });
      if (first.info.width) { ctx.width = first.info.width; ctx.height = first.info.height; }
    }
    res.frames.forEach(function (f) { f.codec = 'av2'; });
    return {
      tables: tables, frames: res.frames,
      track: { id: 1, type: 'video', codec: 'av2', codecName: 'AV2',
               width: res.info.width, height: res.info.height,
               fps: res.info.fps, sampleCount: res.frames.length,
               profile: res.info.seqProfileIdc != null ? 'Profile ' + res.info.seqProfileIdc : '' },
      info: res.info, ctx: ctx
    };
  }

  MA.registerCodec('av2', {
    id: 'av2',
    name: 'AV2',
    scanOBUs: scanOBUs,
    obuTypeName: obuName,
    isFrameObu: isFrameObu,
    parseSequenceHeader: parseSequenceHeader,
    parseFrameHeader: parseFrameHeaderObu,
    parseAv2C: parseAv2C,
    analyzeOBUs: analyzeOBUs,
    buildSampleSyntax: buildSampleSyntax,
    makeContext: makeContext,
    analyzeIVF: analyzeIVF
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
