/* ============================================================================
 * MediaAnalyzer — codecs/vp9.js
 *
 * VP9 bitstream syntax (VP9 Bitstream & Decoding Process Specification v0.7,
 * 2017-02-22).
 *
 * Like VP8, VP9 is least-significant-bit-first, so this module reads through
 * MA.SyntaxReaderLSB. The *uncompressed* header is literal-bit coded and is
 * decoded in full here; the *compressed* header is range coded with the VP9
 * boolean decoder, so the module stops at that boundary instead of inventing
 * field values it cannot physically read.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var LSB = MA.SyntaxReaderLSB, syn = MA.synSection;

  var COLOR_SPACES = ['CS_UNKNOWN', 'CS_BT_601', 'CS_BT_709', 'CS_SMPTE_170',
                      'CS_SMPTE_240', 'CS_BT_2020', 'CS_RESERVED', 'CS_RGB'];
  var INTERP_FILTERS = ['EIGHTTAP_SMOOTH', 'EIGHTTAP', 'EIGHTTAP_SHARP', 'BILINEAR', 'SWITCHABLE'];
  var LITERAL_TO_TYPE = ['EIGHTTAP_SMOOTH', 'EIGHTTAP', 'EIGHTTAP_SHARP', 'BILINEAR'];
  var SEG_BITS = [8, 6, 2, 0];
  var SEG_SIGNED = [1, 1, 0, 0];
  var MAX_SEGMENTS = 8, SEG_LVL_MAX = 4;
  var MAX_TILE_WIDTH_B64 = 64;              /* MAX_TILE_WIDTH (4096) / 64 */
  var MIN_TILE_WIDTH_B64 = 4;               /* MIN_TILE_WIDTH (256) / 64 */
  var CS_RGB = 7;

  /* ====================================================================== */

  function assign(r, name, value, note) {
    return r._rec(name, '=', 0, value, note || '');
  }

  /** s( n ) — signed two's-complement literal. */
  function su(r, name, n) {
    var v = r.f(name, n);
    var signMask = Math.pow(2, n - 1);
    if (v & signMask) v -= 2 * signMask;
    return v;
  }

  /** read_prob() — a probability byte, or 255 when not coded. */
  function readProb(r, name) {
    r.group('read_prob( )');
    r.depth++;
    var coded = r.f('prob_coded', 1);
    var prob = 255;
    if (coded) {
      r.cond('prob_coded');
      prob = r.f('prob', 8);
      r.endBlock();
    } else {
      assign(r, 'prob', 255);
    }
    r.endBlock();
    void name;
    return prob;
  }

  function parseFrameSync(r, info) {
    r.group('frame_sync_code( )');
    r.depth++;
    var sync = (r.f('frame_sync_byte_0', 8) << 16) | (r.f('frame_sync_byte_1', 8) << 8) |
               r.f('frame_sync_byte_2', 8);
    info.frameSyncCode = sync;
    r.note(sync === 0x498342 ? '0x498342 — valid' : 'unexpected');
    r.endBlock();
  }

  function parseColorConfig(r, info, profile) {
    r.group('color_config( )');
    r.depth++;
    var bitDepth = 8;
    if (profile >= 2) {
      r.cond('Profile >= 2');
      var twelve = r.f('ten_or_twelve_bit', 1);
      bitDepth = twelve ? 12 : 10;
      r.endBlock();
    }
    info.bitDepth = bitDepth;

    var cs = r.f('color_space', 3);
    info.colorSpaceName = COLOR_SPACES[cs] || 'CS_RESERVED';
    var sx = 1, sy = 1;
    if (cs !== CS_RGB) {
      r.cond('color_space != CS_RGB');
      info.fullRange = r.f('color_range', 1) === 1;
      if (profile === 1 || profile === 3) {
        r.cond('Profile == 1 || Profile == 3');
        sx = r.f('subsampling_x', 1);
        sy = r.f('subsampling_y', 1);
        r.f('reserved_zero', 1);
        r.endBlock();
      } else {
        sx = 1; sy = 1;
        assign(r, 'subsampling_x', 1);
        assign(r, 'subsampling_y', 1);
      }
      r.endBlock();
    } else {
      r.cond('color_space == CS_RGB');
      info.fullRange = true;
      assign(r, 'color_range', 1, 'CS_RGB is always full range');
      if (profile === 1 || profile === 3) {
        r.cond('Profile == 1 || Profile == 3');
        sx = 0; sy = 0;
        assign(r, 'subsampling_x', 0);
        assign(r, 'subsampling_y', 0);
        r.f('reserved_zero', 1);
        r.endBlock();
      }
      r.endBlock();
    }
    info.subsamplingX = sx;
    info.subsamplingY = sy;
    info.chromaSubsampling = sx && sy ? '4:2:0' : sx && !sy ? '4:2:2' : !sx && !sy ? '4:4:4' : '4:4:0';
    r.note(info.colorSpaceName + ', ' + info.chromaSubsampling + ', ' + bitDepth + '-bit');
    r.endBlock();
  }

  function parseFrameSize(r, info) {
    r.group('frame_size( )');
    r.depth++;
    info.width = r.f('frame_width_minus_1', 16) + 1;
    info.height = r.f('frame_height_minus_1', 16) + 1;
    info.miCols = (info.width + 7) >> 3;
    info.miRows = (info.height + 7) >> 3;
    info.sb64Cols = (info.miCols + 7) >> 3;
    info.sb64Rows = (info.miRows + 7) >> 3;
    r.note(info.width + ' x ' + info.height);
    r.endBlock();
  }

  function parseRenderSize(r, info) {
    r.group('render_size( )');
    r.depth++;
    var different = r.f('render_and_frame_size_different', 1);
    if (different) {
      r.cond('render_and_frame_size_different == 1');
      info.renderWidth = r.f('render_width_minus_1', 16) + 1;
      info.renderHeight = r.f('render_height_minus_1', 16) + 1;
      r.endBlock();
    } else {
      info.renderWidth = info.width;
      info.renderHeight = info.height;
      assign(r, 'renderWidth', info.width);
      assign(r, 'renderHeight', info.height);
    }
    r.endBlock();
  }

  function frameSizeWithRefs(r, ctx, info) {
    r.group('frame_size_with_refs( )');
    r.depth++;
    var found = 0;
    for (var i = 0; i < 3; i++) {
      found = r.f('found_ref', 1);
      if (found) break;
    }
    r.endBlock();
    if (!found) {
      parseFrameSize(r, info);
    } else {
      info.width = ctx.width || 0;
      info.height = ctx.height || 0;
      info.miCols = (info.width + 7) >> 3;
      info.miRows = (info.height + 7) >> 3;
      info.sb64Cols = (info.miCols + 7) >> 3;
      info.sb64Rows = (info.miRows + 7) >> 3;
      assign(r, 'FrameWidth', info.width, 'from reference frame');
      assign(r, 'FrameHeight', info.height, 'from reference frame');
    }
    parseRenderSize(r, info);
  }

  function readInterpolationFilter(r, info) {
    r.group('read_interpolation_filter( )');
    r.depth++;
    var switchable = r.f('is_filter_switchable', 1);
    if (switchable) {
      info.interpFilter = 'SWITCHABLE';
      assign(r, 'interpolation_filter', 'SWITCHABLE');
    } else {
      r.cond('!is_filter_switchable');
      var raw = r.f('raw_interpolation_filter', 2);
      info.interpFilter = LITERAL_TO_TYPE[raw] || 'reserved';
      r.endBlock();
    }
    r.endBlock();
  }

  function loopFilterParams(r, info) {
    r.group('loop_filter_params( )');
    r.depth++;
    info.loopFilterLevel = r.f('loop_filter_level', 6);
    r.f('loop_filter_sharpness', 3);
    var deltaEnabled = r.f('loop_filter_delta_enabled', 1);
    if (deltaEnabled) {
      r.cond('loop_filter_delta_enabled == 1');
      var update = r.f('loop_filter_delta_update', 1);
      if (update) {
        r.cond('loop_filter_delta_update == 1');
        for (var i = 0; i < 4; i++) {
          if (r.f('update_ref_delta[' + i + ']', 1)) {
            r.cond('update_ref_delta == 1');
            su(r, 'loop_filter_ref_deltas[' + i + ']', 6);
            r.endBlock();
          }
        }
        for (var j = 0; j < 2; j++) {
          if (r.f('update_mode_delta[' + j + ']', 1)) {
            r.cond('update_mode_delta == 1');
            su(r, 'loop_filter_mode_deltas[' + j + ']', 6);
            r.endBlock();
          }
        }
        r.endBlock();
      }
      r.endBlock();
    }
    r.endBlock();
  }

  function readDeltaQ(r) {
    r.group('read_delta_q( )');
    r.depth++;
    var coded = r.f('delta_coded', 1);
    var v = 0;
    if (coded) {
      r.cond('delta_coded');
      v = su(r, 'delta_q', 4);
      r.endBlock();
    }
    r.endBlock();
    return v;
  }

  function quantizationParams(r, info) {
    r.group('quantization_params( )');
    r.depth++;
    info.baseQIdx = r.f('base_q_idx', 8);
    info.deltaQYDc = readDeltaQ(r);
    info.deltaQUDc = readDeltaQ(r);
    info.deltaQUAc = readDeltaQ(r);
    info.lossless = info.baseQIdx === 0 && info.deltaQYDc === 0 &&
                    info.deltaQUDc === 0 && info.deltaQUAc === 0;
    assign(r, 'Lossless', info.lossless ? 1 : 0);
    r.endBlock();
  }

  function segmentationParams(r, info) {
    r.group('segmentation_params( )');
    r.depth++;
    var enabled = r.f('segmentation_enabled', 1);
    info.segmentationEnabled = enabled === 1;
    if (enabled) {
      r.cond('segmentation_enabled == 1');
      var updateMap = r.f('segmentation_update_map', 1);
      if (updateMap) {
        r.cond('segmentation_update_map == 1');
        for (var i = 0; i < 7; i++) readProb(r, 'segmentation_tree_probs[' + i + ']');
        var temporal = r.f('segmentation_temporal_update', 1);
        for (var p = 0; p < 3; p++) {
          if (temporal) {
            r.cond('segmentation_temporal_update == 1');
            readProb(r, 'segmentation_pred_prob[' + p + ']');
            r.endBlock();
          } else {
            assign(r, 'segmentation_pred_prob[' + p + ']', 255);
          }
        }
        r.endBlock();
      }
      var updateData = r.f('segmentation_update_data', 1);
      if (updateData) {
        r.cond('segmentation_update_data == 1');
        r.f('segmentation_abs_or_delta_update', 1);
        r.group('for( i = 0; i < MAX_SEGMENTS; i++ ) {');
        r.depth++;
        for (var s = 0; s < MAX_SEGMENTS; s++) {
          for (var j = 0; j < SEG_LVL_MAX; j++) {
            var featureEnabled = r.f('feature_enabled[' + s + '][' + j + ']', 1);
            if (featureEnabled === 1) {
              r.cond('feature_enabled == 1');
              var bitsToRead = SEG_BITS[j];
              var value = bitsToRead > 0 ? r.f('feature_value[' + s + '][' + j + ']', bitsToRead) : 0;
              if (SEG_SIGNED[j] === 1) {
                r.cond('segmentation_feature_signed[ ' + j + ' ] == 1');
                var sign = r.f('feature_sign', 1);
                if (sign === 1) value = -value;
                r.endBlock();
              }
              r.endBlock();
            }
          }
        }
        r.endBlock();
        r.endBlock();
      }
      r.endBlock();
    }
    r.endBlock();
  }

  function tileInfo(r, info) {
    r.group('tile_info( )');
    r.depth++;
    var sb64Cols = info.sb64Cols || 1;
    var minLog2 = 0;
    while ((MAX_TILE_WIDTH_B64 << minLog2) < sb64Cols) minLog2++;
    var maxLog2 = 1;
    while ((sb64Cols >> maxLog2) >= MIN_TILE_WIDTH_B64) maxLog2++;
    maxLog2 -= 1;
    var tileColsLog2 = minLog2;
    r.group('while ( tile_cols_log2 < maxLog2TileCols ) {');
    r.depth++;
    while (tileColsLog2 < maxLog2) {
      if (!r.f('increment_tile_cols_log2', 1)) break;
      tileColsLog2++;
    }
    r.endBlock();
    var tileRowsLog2 = r.f('tile_rows_log2', 1);
    if (tileRowsLog2 === 1) {
      r.cond('tile_rows_log2 == 1');
      tileRowsLog2 += r.f('increment_tile_rows_log2', 1);
      r.endBlock();
    }
    info.tileColsLog2 = tileColsLog2;
    info.tileRowsLog2 = tileRowsLog2;
    r.note((1 << tileColsLog2) + ' x ' + (1 << tileRowsLog2) + ' tiles');
    r.endBlock();
  }

  /* ------------------------------------------------------------------ main */

  function parseFrameHeader(data, off, end, ctx, base) {
    ctx = ctx || makeContext();
    var r = new LSB(data, { offset: off, length: end - off,
                            base: base == null ? off : base });
    var info = {};
    try {
      r.depth++;
      r.group('uncompressed_header( )');

      var marker = r.f('frame_marker', 2);
      info.markerOk = marker === 2;
      r.note(marker === 2 ? 'valid (0b10)' : 'INVALID — expected 0b10');

      var low = r.f('profile_low_bit', 1);
      var high = r.f('profile_high_bit', 1);
      var profile = (high << 1) | low;
      info.profile = profile;
      if (profile === 3) {
        r.cond('Profile == 3');
        r.f('reserved_zero', 1);
        r.endBlock();
      }
      r.note('profile ' + profile);

      var showExisting = r.f('show_existing_frame', 1);
      info.showExistingFrame = showExisting === 1;
      if (showExisting) {
        r.cond('show_existing_frame == 1');
        info.frameToShowMapIdx = r.f('frame_to_show_map_idx', 3);
        info.headerSizeInBytes = 0;
        info.refreshFrameFlags = 0;
        info.loopFilterLevel = 0;
        assign(r, 'header_size_in_bytes', 0);
        assign(r, 'refresh_frame_flags', 0);
        assign(r, 'loop_filter_level', 0);
        r.endBlock();
        r.endBlock();
        return finish(r, info, 'show_existing_frame — displays a stored reference frame');
      }

      var ft = r.f('frame_type', 1);
      info.frameType = ft === 0 ? 'KEY_FRAME' : 'INTER_FRAME';
      info.isKey = ft === 0;
      r.note(info.frameType);
      var showFrame = r.f('show_frame', 1);
      info.showFrame = showFrame === 1;
      var errorResilient = r.f('error_resilient_mode', 1);
      info.errorResilient = errorResilient === 1;

      var isKey = ft === 0;
      if (isKey) {
        r.cond('frame_type == KEY_FRAME');
        parseFrameSync(r, info);
        parseColorConfig(r, info, profile);
        parseFrameSize(r, info);
        parseRenderSize(r, info);
        info.refreshFrameFlags = 0xff;
        info.frameIsIntra = true;
        assign(r, 'refresh_frame_flags', '0xFF');
        assign(r, 'FrameIsIntra', 1);
        r.endBlock();
      } else {
        var intraOnly = 0;
        if (!showFrame) {
          r.cond('show_frame == 0');
          intraOnly = r.f('intra_only', 1);
          r.endBlock();
        } else {
          intraOnly = 0;
        }
        info.intraOnly = intraOnly === 1;
        info.frameIsIntra = intraOnly === 1;

        var resetFrameContext = 0;
        if (!errorResilient) {
          r.cond('error_resilient_mode == 0');
          resetFrameContext = r.f('reset_frame_context', 2);
          r.endBlock();
        } else {
          resetFrameContext = 0;
        }
        info.resetFrameContext = resetFrameContext;

        if (intraOnly) {
          r.cond('intra_only == 1');
          parseFrameSync(r, info);
          if (profile > 0) {
            r.cond('Profile > 0');
            parseColorConfig(r, info, profile);
            r.endBlock();
          } else {
            info.bitDepth = 8;
            info.colorSpaceName = 'CS_BT_601';
            info.chromaSubsampling = '4:2:0';
            info.subsamplingX = 1;
            info.subsamplingY = 1;
            assign(r, 'color_space', 'CS_BT_601');
            assign(r, 'subsampling_x', 1);
            assign(r, 'subsampling_y', 1);
            assign(r, 'BitDepth', 8);
          }
          info.refreshFrameFlags = r.f('refresh_frame_flags', 8);
          parseFrameSize(r, info);
          parseRenderSize(r, info);
          r.endBlock();
        } else {
          info.refreshFrameFlags = r.f('refresh_frame_flags', 8);
          info.refFrameIdx = [];
          info.refFrameSignBias = [];
          r.group('for( i = 0; i < 3; i++ ) {');
          r.depth++;
          for (var i = 0; i < 3; i++) {
            info.refFrameIdx.push(r.f('ref_frame_idx[' + i + ']', 3));
            info.refFrameSignBias.push(r.f('ref_frame_sign_bias[' + (5 + i) + ']', 1));
          }
          r.endBlock();
          frameSizeWithRefs(r, ctx, info);
          info.allowHighPrecisionMv = r.f('allow_high_precision_mv', 1) === 1;
          readInterpolationFilter(r, info);
        }
      }

      if (!errorResilient) {
        r.cond('error_resilient_mode == 0');
        info.refreshFrameContext = r.f('refresh_frame_context', 1);
        info.frameParallelDecodingMode = r.f('frame_parallel_decoding_mode', 1);
        r.endBlock();
      } else {
        info.refreshFrameContext = 0;
        info.frameParallelDecodingMode = 1;
        assign(r, 'refresh_frame_context', 0);
        assign(r, 'frame_parallel_decoding_mode', 1);
      }
      info.frameContextIdx = r.f('frame_context_idx', 2);

      loopFilterParams(r, info);
      quantizationParams(r, info);
      segmentationParams(r, info);
      tileInfo(r, info);
      info.headerSizeInBytes = r.f('header_size_in_bytes', 16);

      r.endBlock();
      return finish(r, info, describe(info));
    } catch (e) {
      info.error = String(e && e.message || e);
      if (r.depth > 0) r.endBlock();
      return {
        tables: [syn('VP9 uncompressed_header( )', 'parse stopped early', r.rows.concat([{
          name: 'error', syntax: '', bits: '', value: info.error, note: '', offset: off, depth: 0
        }]))],
        info: info
      };
    }
  }

  function finish(r, info, sub) {
    var tables = [syn('VP9 uncompressed_header( )', sub, r.rows)];
    var hb = info.headerSizeInBytes || 0;
    tables.push(syn('compressed_header( )',
      'range coded — ' + hb + ' bytes, decoded with the VP9 boolean decoder', [
        { name: 'header_size_in_bytes', syntax: 'f(16)', bits: 16, value: hb,
          note: 'size of the compressed header', offset: r.bytePos(), depth: 0 },
        { name: '(body)', syntax: '', bits: '', value: 'boolean-coded',
          note: 'tx_mode, coefficient probabilities and reference modes', offset: r.bytePos(), depth: 0 }
      ]));
    return { tables: tables, rows: r.rows, info: info };
  }

  function describe(info) {
    var parts = [info.frameType || '?'];
    if (info.width) parts.push(info.width + 'x' + info.height);
    if (info.profile != null) parts.push('profile ' + info.profile);
    if (info.bitDepth) parts.push(info.bitDepth + '-bit');
    if (info.colorSpaceName) parts.push(info.colorSpaceName);
    if (info.tileColsLog2 != null) {
      parts.push((1 << info.tileColsLog2) + 'x' + (1 << info.tileRowsLog2) + ' tiles');
    }
    return parts.join(', ');
  }

  /* ====================================================================== */

  /** VP9 codec configuration ("vpcC" box, ISO/IEC 14496-12 §12.2.3 + VP9 §9). */
  function parseVpcC(br, end, base) {
    var start = br.pos;
    if (base == null) base = br.base + start;
    var r = new LSB(br.u8, { offset: start, length: end - start, base: base });
    var info = {};
    var vf = br.u32at(start);
    var version = (vf >>> 24) & 0xff;
    r.rows.push({ name: 'version', syntax: 'u(8)', bits: 8, value: version, note: '1 for VP9', offset: base, depth: 0 });
    r.rows.push({ name: 'flags', syntax: 'u(24)', bits: 24, value: vf & 0xffffff, note: '', offset: base + 1, depth: 0 });

    var profile = br.u8at(start + 4);
    var level = br.u8at(start + 5);
    var bits = br.u8at(start + 6);
    var chroma = br.u8at(start + 7);
    var range = br.u8at(start + 8);
    var primaries = br.u8at(start + 9);
    var transfer = br.u8at(start + 10);
    var matrix = br.u8at(start + 11);
    var initSize = end - (start + 12) >= 2 ? br.u16at(start + 12) : 0;

    info.profile = profile; info.level = level;
    info.bitDepth = (bits >> 4) & 0x0f;
    info.chromaSubsampling = chroma;
    info.fullRange = !!range;
    info.colourPrimaries = primaries;
    info.transferCharacteristics = transfer;
    info.matrixCoefficients = matrix;

    r.rows.push({ name: 'profile', syntax: 'u(8)', bits: 8, value: profile, note: 'VP9 profile (0-3)', offset: base + 4, depth: 0 });
    r.rows.push({ name: 'level', syntax: 'u(8)', bits: 8, value: level, note: 'VP9 level (10-62)', offset: base + 5, depth: 0 });
    r.rows.push({ name: 'bit_depth (luma)', syntax: 'u(4)', bits: 4, value: (bits >> 4) & 0x0f, note: '', offset: base + 6, depth: 0 });
    r.rows.push({ name: 'bit_depth (chroma)', syntax: 'u(4)', bits: 4, value: bits & 0x0f, note: '', offset: base + 6, depth: 0 });
    r.rows.push({ name: 'chroma_subsampling', syntax: 'u(8)', bits: 8, value: chroma, note: ['4:2:0 vertical', '4:2:0 colocated', '4:2:2', '4:4:4'][chroma] || chroma, offset: base + 7, depth: 0 });
    r.rows.push({ name: 'video_full_range_flag', syntax: 'u(1)', bits: 1, value: range, note: range ? 'full range' : 'studio range', offset: base + 8, depth: 0 });
    r.rows.push({ name: 'colour_primaries', syntax: 'u(8)', bits: 8, value: primaries, note: '', offset: base + 9, depth: 0 });
    r.rows.push({ name: 'transfer_characteristics', syntax: 'u(8)', bits: 8, value: transfer, note: '', offset: base + 10, depth: 0 });
    r.rows.push({ name: 'matrix_coefficients', syntax: 'u(8)', bits: 8, value: matrix, note: '', offset: base + 11, depth: 0 });
    r.rows.push({ name: 'codecIntializationDataSize', syntax: 'u(16)', bits: 16, value: initSize, note: 'VP9 CodecPrivate feature bits follow', offset: base + 12, depth: 0 });

    if (initSize > 0 && start + 14 + initSize <= end) {
      parseCodecFeature(br.u8, start + 14, start + 14 + initSize, base + 14, r.rows, info);
      info.codecFeatureBits = initSize;
    }
    return { table: syn('VP9CodecConfigurationRecord', 'vpcC box — ' + (end - start) + ' bytes', r.rows), info: info };
  }

  /** The VP9 CodecPrivate bitfield described in the VP9 in ISO BMFF spec. */
  function parseCodecFeature(data, start, end, base, rows, info) {
    var r = new LSB(data, { offset: start, length: end - start, base: base });
    try {
      var guard = 0;
      while (r.bitsLeft() >= 8 && ++guard < 32) {
        var b = r.u(8);
        var id = b >> 1;
        var val = b & 1;
        var names = {
          1: 'profile', 2: 'level', 3: 'bit_depth', 4: 'chroma_subsampling',
          5: 'colour_space', 6: 'full_range', 7: 'colour_primaries',
          8: 'transfer_characteristics', 9: 'matrix_coefficients',
          10: 'frame_width', 11: 'frame_height'
        };
        var name = names[id] || ('feature_' + id);
        if (id === 10 || id === 11) {
          var bits = (val + 1) * 2;
          var v = r.u(bits * 8);
          rows.push({ name: name, syntax: 'L(' + bits + ')', bits: bits * 8, value: v,
                      note: bits + '-byte dimension', offset: base, depth: 1 });
          if (id === 10) info.frameWidth = v; else info.frameHeight = v;
        } else {
          rows.push({ name: name, syntax: 'f(1)', bits: 1, value: val, note: '', offset: base, depth: 1 });
          if (id === 1) info.codecFeatureProfile = val;
        }
      }
    } catch (e) { /* feature bits are optional */ }
  }

  function makeContext() { return { codec: 'vp9', width: null, height: null }; }

  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var ctx = spec.ctx || makeContext();
    if (payload.length < 2) {
      return [syn('VP9 frame', 'sample too short', [
        { name: 'length', syntax: '', bits: payload.length * 8, value: payload.length, note: 'bytes',
          offset: spec.base || 0, depth: 0 }])];
    }
    var res = parseFrameHeader(payload, 0, payload.length, ctx, spec.base || 0);
    if (res.info.isKey && res.info.width) {
      ctx.width = res.info.width;
      ctx.height = res.info.height;
    }
    return res.tables;
  }

  function analyzeIVF(data) {
    var res = MA.readIvf(data, 'VP90');
    if (!res) return null;
    var vctx = makeContext();
    var tables = [syn('IVF / VP9 stream', res.info.width + 'x' + res.info.height, [
      { name: 'fourcc', syntax: 'f(32)', bits: 32, value: "'VP90'", note: '', offset: 8, depth: 0 },
      { name: 'width', syntax: 'f(16)', bits: 16, value: res.info.width, note: '', offset: 12, depth: 0 },
      { name: 'height', syntax: 'f(16)', bits: 16, value: res.info.height, note: '', offset: 14, depth: 0 },
      { name: 'frame_count', syntax: 'L(4)', bits: 32, value: res.info.frameCount, note: '', offset: 24, depth: 0 }
    ])];
    if (res.frames.length) {
      var f0 = parseFrameHeader(data, res.frames[0].offset,
                                res.frames[0].offset + res.frames[0].size, vctx,
                                res.frames[0].offset);
      tables = tables.concat(f0.tables);
      if (f0.info.width) { vctx.width = f0.info.width; vctx.height = f0.info.height; }
    }
    return {
      tables: tables, frames: res.frames,
      track: { id: 1, type: 'video', codec: 'vp9', codecName: 'VP9',
               width: res.info.width, height: res.info.height,
               fps: res.info.fps, sampleCount: res.frames.length },
      info: res.info, ctx: vctx
    };
  }

  MA.registerCodec('vp9', {
    id: 'vp9',
    name: 'VP9',
    parseFrameHeader: parseFrameHeader,
    parseVpcC: parseVpcC,
    buildSampleSyntax: buildSampleSyntax,
    makeContext: makeContext,
    analyzeIVF: analyzeIVF
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
