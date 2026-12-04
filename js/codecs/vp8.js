/* ============================================================================
 * MediaAnalyzer — codecs/vp8.js
 *
 * VP8 bitstream syntax (RFC 6386, "VP8 Data Format and Decoding Guide").
 *
 * VP8 packs its headers least-significant-bit first, so this module uses
 * MA.SyntaxReaderLSB rather than the MSB-first reader the H.26x codecs use.
 *
 * The frame header (RFC 6386 §19.2) is fully literal-bit coded, including the
 * coefficient- and MV-probability update loops. It is decoded in full here.
 * The macroblock prediction data that follows is boolean-coded, so the module
 * stops at that boundary instead of inventing values.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var LSB = MA.SyntaxReaderLSB, syn = MA.synSection;

  var START_CODE = [0x9d, 0x01, 0x2a];
  var FRAME_TYPES = ['key frame', 'inter frame'];
  var COLOR_SPACES = ['YUV', 'reserved (unknown)'];
  var CLAMP_TYPES = ['clamping required', 'no clamping required'];
  var QUANT_INDICES = ['y_ac_qi', 'y_dc_delta', 'y2_dc_delta', 'y2_ac_delta',
                       'uv_dc_delta', 'uv_ac_delta'];

  function assign(r, name, value, note) {
    return r._rec(name, '=', 0, value, note || '');
  }

  /**
   * @param {Uint8Array} data
   * @param {number} off   first byte of the frame
   * @param {number} end   one past the last byte
   * @param {object} ctx   { width, height } from a previous key frame
   */
  function parseFrameHeader(data, off, end, ctx) {
    ctx = ctx || {};
    var r = new LSB(data, { offset: off, length: end - off, base: off });
    var info = {};
    var tables = [];

    try {
      /* ---------------- frame tag (RFC 6386 §9.1) ---------------- */
      r.depth++;
      r.group('frame_tag  // uncompressed data chunk');
      var frameType = r.f('frame_type', 1);
      r.note(frameType === 0 ? '0 = key frame' : '1 = inter frame');
      info.frameType = frameType;
      info.isKey = frameType === 0;

      var version = r.f('version', 3);
      r.note('version ' + version + (version > 3 ? ' (reserved)' : ''));
      info.version = version;

      var showFrame = r.f('show_frame', 1);
      info.showFrame = showFrame === 1;
      info.firstPartSize = r.f('first_part_size', 19);
      r.note(info.firstPartSize + ' bytes in the first partition');
      r.endBlock();

      var keyHeaderBytes = 0;
      if (info.isKey) {
        keyHeaderBytes = 7;
        r.depth++;
        r.group('key_frame_header');
        var sc = [r.un('start_code[' + 0 + ']', 8), r.un('start_code[1]', 8),
                  r.un('start_code[2]', 8)];
        var scOk = sc[0] === START_CODE[0] && sc[1] === START_CODE[1] && sc[2] === START_CODE[2];
        r.note(scOk ? '0x9D 0x01 0x2A — valid key frame' : 'unexpected start code');
        info.startCodeOk = scOk;

        // 14-bit dimensions; VP8 packs them LSB-first within a 16-bit word.
        info.width = r.f('width', 14) & 0x3fff;
        info.hScale = r.f('horizontal_scale', 2);
        info.height = r.f('height', 14) & 0x3fff;
        info.vScale = r.f('vertical_scale', 2);
        info.colorSpace = r.f('color_space', 1);
        info.clampingType = r.f('clamping_type', 1);
        r.note(info.width + ' x ' + info.height + ', ' + COLOR_SPACES[info.colorSpace] +
               ', ' + CLAMP_TYPES[info.clampingType]);
        r.endBlock();
      } else {
        info.width = ctx.width || null;
        info.height = ctx.height || null;
        r.group('// inter frame — picture size inherited from the reference frame');
      }

      /* ---------------- segmentation ---------------- */
      r.depth++;
      var segEnabled = r.f('segmentation_enabled', 1);
      info.segmentationEnabled = segEnabled === 1;
      r.note(segEnabled ? 'segmentation in use' : 'segmentation disabled');
      if (segEnabled) {
        r.cond('segmentation_enabled == 1');
        var segUpdate = r.f('update_mb_segmentation_map', 1);
        var segMap = r.f('update_segment_feature_data', 1);
        if (segMap) {
          r.cond('update_segment_feature_data == 1');
          info.segmentFeatureMode = r.f('segment_feature_mode', 1);
          r.note(info.segmentFeatureMode === 1 ? 'absolute' : 'delta');
          r.group('for( i = 0; i < 4; i++ ) {', 'segment quantizer');
          r.depth++;
          for (var q = 0; q < 4; q++) {
            if (r.f('quantizer_update[' + q + ']', 1)) {
              r.cond('quantizer_update');
              r.f('quantizer_update_value[' + q + ']', 7);
              r.f('quantizer_update_sign[' + q + ']', 1);
              r.endBlock();
            }
          }
          r.endBlock();
          r.group('for( i = 0; i < 4; i++ ) {', 'segment loop filter');
          r.depth++;
          for (var l = 0; l < 4; l++) {
            if (r.f('loop_filter_update[' + l + ']', 1)) {
              r.cond('loop_filter_update');
              r.f('lf_update_value[' + l + ']', 6);
              r.f('lf_update_sign[' + l + ']', 1);
              r.endBlock();
            }
          }
          r.endBlock();
          r.endBlock();
        }
        if (segUpdate) {
          r.cond('update_mb_segmentation_map == 1');
          for (var s = 0; s < 3; s++) {
            if (r.f('segment_prob_update[' + s + ']', 1)) {
              r.cond('segment_prob_update');
              var prob = r.f('segment_prob[' + s + ']', 8);
              if (prob === 0) r.note('255 (a coded 0 means 255)');
              r.endBlock();
            }
          }
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();

      /* ---------------- loop filter ---------------- */
      r.depth++;
      r.group('loop_filter_header');
      info.filterType = r.f('filter_type', 1);
      r.note(info.filterType ? 'simple filter' : 'normal filter');
      info.loopFilterLevel = r.f('loop_filter_level', 6);
      r.f('sharpness_level', 3);
      r.group('mb_lf_adjustments( )');
      r.depth++;
      var lfDelta = r.f('loop_filter_adj_enable', 1);
      if (lfDelta) {
        r.cond('loop_filter_adj_enable');
        var lfUpdate = r.f('mode_ref_lf_delta_update', 1);
        if (lfUpdate) {
          r.cond('mode_ref_lf_delta_update');
          r.group('for( i = 0; i < 4; i++ ) {', 'reference frame deltas');
          r.depth++;
          for (var a = 0; a < 4; a++) {
            if (r.f('ref_frame_delta_update_flag[' + a + ']', 1)) {
              r.cond('ref_frame_delta_update_flag');
              r.f('delta_magnitude[' + a + ']', 6);
              r.f('delta_sign[' + a + ']', 1);
              r.endBlock();
            }
          }
          r.endBlock();
          r.group('for( i = 0; i < 4; i++ ) {', 'macroblock mode deltas');
          r.depth++;
          for (var b = 0; b < 4; b++) {
            if (r.f('mb_mode_delta_update_flag[' + b + ']', 1)) {
              r.cond('mb_mode_delta_update_flag');
              r.f('delta_magnitude[' + b + ']', 6);
              r.f('delta_sign[' + b + ']', 1);
              r.endBlock();
            }
          }
          r.endBlock();
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
      r.endBlock();

      /* ---------------- token partitions ---------------- */
      var parts = r.f('log2_nbr_of_DCT_partitions', 2);
      info.tokenPartitions = 1 << parts;
      r.note(info.tokenPartitions + ' DCT partition(s)');

      /* ---------------- quantiser indices ---------------- */
      r.depth++;
      r.group('quant_indices( )');
      info.yAcQi = r.f('y_ac_qi', 7);
      r.note('base quantiser index ' + info.yAcQi + ' (0-127)');
      info.quantDeltas = {};
      for (var qi = 1; qi < 6; qi++) {
        var present = r.f(QUANT_INDICES[qi] + '_present', 1);
        if (present) {
          r.cond(QUANT_INDICES[qi] + '_present');
          var mag = r.f(QUANT_INDICES[qi] + '_magnitude', 4);
          var sign = r.f(QUANT_INDICES[qi] + '_sign', 1);
          info.quantDeltas[QUANT_INDICES[qi]] = sign ? -mag : mag;
          r.endBlock();
        } else {
          info.quantDeltas[QUANT_INDICES[qi]] = 0;
        }
      }
      r.endBlock();

      /* ---------------- reference buffer refresh ---------------- */
      if (info.isKey) {
        info.refreshEntropyProbs = r.f('refresh_entropy_probs', 1) === 1;
        info.refreshLast = true;
        assign(r, 'refresh_last', 1, 'key frame');
      } else {
        var refreshGolden = r.f('refresh_golden_frame', 1) === 1;
        var refreshAlternate = r.f('refresh_alternate_frame', 1) === 1;
        if (!refreshGolden) {
          r.cond('!refresh_golden_frame');
          r.f('copy_buffer_to_golden', 2);
          r.endBlock();
        }
        if (!refreshAlternate) {
          r.cond('!refresh_alternate_frame');
          r.f('copy_buffer_to_alternate', 2);
          r.endBlock();
        }
        r.f('sign_bias_golden', 1);
        r.f('sign_bias_alternate', 1);
        info.refreshEntropyProbs = r.f('refresh_entropy_probs', 1) === 1;
        info.refreshLast = r.f('refresh_last', 1) === 1;
      }

      /* ---------------- token probability updates ---------------- */
      r.group('token_prob_update( )');
      r.depth++;
      var probFlags = 0, probUpdates = 0;
      for (var ci = 0; ci < 4; ci++) {
        for (var cj = 0; cj < 8; cj++) {
          for (var ck = 0; ck < 3; ck++) {
            for (var cl = 0; cl < 11; cl++) {
              var update = r.u(1);
              probFlags++;
              if (update) {
                probUpdates++;
                r.f('coeff_prob[' + ci + '][' + cj + '][' + ck + '][' + cl + ']', 8);
              }
            }
          }
        }
      }
      info.coeffProbFlags = probFlags;
      assign(r, 'coeff_prob_update_flags', probFlags, probUpdates + ' updated');
      r.endBlock();

      var noSkip = r.f('mb_no_skip_coeff', 1);
      if (noSkip) {
        r.cond('mb_no_skip_coeff == 1');
        info.probSkipFalse = r.f('prob_skip_false', 8);
        r.endBlock();
      }

      if (!info.isKey) {
        info.probIntra = r.f('prob_intra', 8);
        info.probLast = r.f('prob_last', 8);
        info.probGf = r.f('prob_gf', 8);
        if (r.f('intra_16x16_prob_update_flag', 1)) {
          r.cond('intra_16x16_prob_update_flag');
          for (var p16 = 0; p16 < 4; p16++) r.f('intra_16x16_prob[' + p16 + ']', 8);
          r.endBlock();
        }
        if (r.f('intra_chroma_prob_update_flag', 1)) {
          r.cond('intra_chroma_prob_update_flag');
          for (var pc = 0; pc < 3; pc++) r.f('intra_chroma_prob[' + pc + ']', 8);
          r.endBlock();
        }
        r.group('mv_prob_update( )');
        r.depth++;
        var mvUpdates = 0;
        for (var mi = 0; mi < 2; mi++) {
          for (var mj = 0; mj < 19; mj++) {
            if (r.u(1)) {
              mvUpdates++;
              r.f('mv_prob[' + mi + '][' + mj + ']', 7);
            }
          }
        }
        assign(r, 'mv_prob_update_flags', 38, mvUpdates + ' updated');
        r.endBlock();
      }

      info.headerSizeBytes = Math.ceil(r.bitPos() / 8);
      info.tables = tables;

      tables.push(syn('VP8 uncompressed frame header', describe(info), r.rows));

      /* The remaining bytes of the first partition are boolean-coded. */
      var firstPartEnd = off + 3 + keyHeaderBytes + info.firstPartSize;
      info.firstPartitionEnd = firstPartEnd;
      var remaining = firstPartEnd - (off + info.headerSizeBytes);
      if (remaining > 0) {
        tables.push(syn('compressed header / macroblock modes',
          'boolean-coded — ' + remaining + ' bytes inside the first partition', [
            { name: 'first_partition_body', syntax: '', bits: remaining * 8, value: remaining,
              note: 'decoded with the VP8 boolean arithmetic decoder',
              offset: off + info.headerSizeBytes, depth: 0 }
          ]));
      }

      /* Token partition sizes sit after the first partition (RFC 6386 §9.5). */
      if (info.tokenPartitions > 1) {
        var sizes = [];
        var pos = firstPartEnd;
        var n = info.tokenPartitions - 1;
        var ok = pos + n * 3 <= end;
        for (var t = 0; t < n && ok; t++) {
          var v = data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16);
          sizes.push(v);
          pos += 3;
        }
        info.tokenPartitionSizes = sizes;
        var rows = [];
        for (var ti = 0; ti < sizes.length; ti++) {
          rows.push({ name: 'token_partition_size[' + ti + ']', syntax: 'L(24)', bits: 24,
                      value: sizes[ti], note: '', offset: firstPartEnd + ti * 3, depth: 0 });
        }
        tables.push(syn('token partition sizes', sizes.join(', ') + ' bytes',
          rows.length ? rows : [{ name: '(unavailable)', syntax: '', bits: '', value: '—',
                                  note: 'outside sample', offset: firstPartEnd, depth: 0 }]));
      }
    } catch (e) {
      info.error = String(e && e.message || e);
      tables.push(syn('VP8 frame header', 'parse stopped early', r.rows.concat([{
        name: 'error', syntax: '', bits: '', value: info.error, note: '', offset: off, depth: 0
      }])));
    }

    return { tables: tables, info: info };
  }

  function describe(info) {
    var bits = [];
    bits.push(FRAME_TYPES[info.frameType] || '?');
    if (info.width) bits.push(info.width + 'x' + info.height);
    if (info.version != null) bits.push('version ' + info.version);
    if (info.tokenPartitions) bits.push(info.tokenPartitions + ' partitions');
    if (info.yAcQi != null) bits.push('y_ac_qi ' + info.yAcQi);
    return bits.join(', ');
  }

  /** Attach a per-sample syntax builder to a track context. */
  function makeContext() {
    return { codec: 'vp8', width: null, height: null };
  }

  /**
   * Build the syntax tables for one sample. The context remembers the last key
   * frame's dimensions so inter frames can report a picture size.
   */
  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var ctx = spec.ctx || makeContext();
    if (payload.length < 3) {
      return [syn('VP8 frame', 'sample too short', [
        { name: 'length', syntax: '', bits: payload.length * 8, value: payload.length,
          note: 'bytes', offset: spec.base || 0, depth: 0 }
      ])];
    }
    var res = parseFrameHeader(payload, 0, payload.length, ctx);
    // Re-base the row offsets onto the file.
    if (spec.base) rebase(res.tables, spec.base);
    if (res.info.isKey && res.info.width) {
      ctx.width = res.info.width;
      ctx.height = res.info.height;
    }
    return res.tables;
  }

  function rebase(tables, base) {
    tables.forEach(function (t) {
      t.rows.forEach(function (row) {
        if (row.offset != null) row.offset += base;
      });
    });
  }

  /** The WebM CodecPrivate for V_VP8 is empty; expose a stub for symmetry. */
  function parseCompressionData(data, start, end, base) {
    return {
      table: syn('VP8 codec private', (end - start) + ' bytes',
        (end - start) === 0
          ? [{ name: 'codec_private', syntax: '', bits: 0, value: '(empty)',
               note: 'VP8 carries no out-of-band configuration', offset: base || 0, depth: 0 }]
          : [{ name: 'codec_private', syntax: '', bits: (end - start) * 8, value: end - start,
               note: 'unexpected trailing data', offset: base || 0, depth: 0 }]),
      info: {}
    };
  }

  /** Parse a whole IVF container carrying VP8 frames. */
  function analyzeIVF(data) {
    var res = MA.readIvf(data, 'VP8');
    if (!res) return null;
    var vctx = makeContext();
    var tables = res.info.width ? [syn('IVF / VP8 stream', res.info.width + 'x' + res.info.height, [
      { name: 'frame_count', syntax: 'u(32) le', bits: 32, value: res.info.frameCount, note: '', offset: res.headerOffset, depth: 0 },
      { name: 'width', syntax: 'u(16) le', bits: 16, value: res.info.width, note: '', offset: res.headerOffset + 12, depth: 0 },
      { name: 'height', syntax: 'u(16) le', bits: 16, value: res.info.height, note: '', offset: res.headerOffset + 14, depth: 0 }
    ])] : [];
    return {
      tables: tables, frames: res.frames,
      track: { id: 1, type: 'video', codec: 'vp8', codecName: 'VP8',
               width: res.info.width, height: res.info.height,
               fps: res.info.fps, sampleCount: res.frames.length },
      info: res.info, ctx: vctx
    };
  }

  MA.registerCodec('vp8', {
    id: 'vp8',
    name: 'VP8',
    parseFrameHeader: parseFrameHeader,
    buildSampleSyntax: buildSampleSyntax,
    parseCompressionData: parseCompressionData,
    makeContext: makeContext,
    analyzeIVF: analyzeIVF
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
