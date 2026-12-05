/* ============================================================================
 * MediaAnalyzer — codecs/mpeg4p2.js
 *
 * MPEG-4 Part 2 Visual (ISO/IEC 14496-2 — DivX/Xvid-era "MPEG-4").
 *
 * The stream is start-code framed exactly like MPEG-2 video:
 * 0x000001 followed by one suffix byte identifying the unit:
 *   0x00–0x1F  video_object_start      — video_object_id
 *   0x20–0x2F  video_object_layer_start — the VOL header: geometry + timing
 *   0xB0       visual_object_sequence_start — profile_and_level_indication
 *   0xB1       visual_object_sequence_end
 *   0xB2       user_data                  — often the encoder tag ("XviD…")
 *   0xB3       group_of_vop_start         — GOV time code
 *   0xB5       visual_object_start
 *   0xB6       vop_start                  — one coded picture (I/P/B/S)
 *
 * A VOP header's time_increment field width depends on the VOL's
 * vop_time_increment_resolution, so the VOL info is kept on the shared
 * context (`spec.ctx.vol`) the container hands to every sample.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var SR = MA.SyntaxReader;

  var VOP_TYPES = ['I', 'P', 'B', 'S'];

  var ASPECT_RATIOS = ['forbidden', '1:1 (square)', '12:11', '10:11', '16:11', '40:33',
                       'reserved', 'reserved', 'reserved', 'reserved', 'reserved',
                       'reserved', 'reserved', 'reserved', 'reserved', 'extended PAR'];

  var SHAPES = ['rectangular', 'binary', 'binary only', 'grayscale'];

  /** video_object_type_indication (ISO/IEC 14496-2 Table 6-11). */
  var VO_TYPE_NAMES = {
    0x00: 'Reserved',
    0x01: 'Simple Object Type',
    0x02: 'Simple Scalable Object Type',
    0x03: 'Core Object Type',
    0x04: 'Main Object Type',
    0x05: 'N-bit Object Type',
    0x06: 'Basic Animated 2D Texture',
    0x07: 'Animated 2D Mesh',
    0x08: 'Simple Face',
    0x09: 'Still Scalable Texture',
    0x0A: 'Advanced Real Time Simple',
    0x0B: 'Core Scalable',
    0x0C: 'Advanced Coding Efficiency',
    0x0D: 'Advanced Scalable Texture',
    0x0E: 'Simple FBA',
    0x0F: 'Simple Studio',
    0x10: 'Core Studio',
    0x11: 'Advanced Simple',
    0x12: 'Fine Granularity Scalable'
  };

  /** visual_object_type (Table 6-6). */
  var VISUAL_OBJECT_TYPES = {
    0: 'reserved', 1: 'video ID', 2: 'still texture ID', 3: 'mesh ID',
    4: 'FBA ID', 5: '3D mesh ID'
  };

  var SPRITE_NAMES_1BIT = ['not used', 'static'];
  var SPRITE_NAMES_2BIT = ['not used', 'static', 'GMC', 'reserved'];

  /** profile_and_level_indication (high nibble = profile, low = level). */
  var PAL_PROFILES = {
    0x1: 'Simple', 0x2: 'Simple Scalable', 0x3: 'Core', 0x4: 'Main',
    0x5: 'N-bit', 0x6: 'Scalable Texture', 0x7: 'Simple Face',
    0x8: 'Basic Animated Texture', 0x9: 'Hybrid', 0xA: 'Advanced Real-Time Simple',
    0xB: 'Core Scalable', 0xC: 'Advanced Coding Efficiency',
    0xD: 'Advanced Core', 0xE: 'Advanced Scalable Texture', 0xF: 'Advanced Simple'
  };

  function palName(pal) {
    var prof = PAL_PROFILES[pal >> 4] || ('profile ' + (pal >> 4));
    return prof + ' Profile @ L' + (pal & 15);
  }

  /* --------------------------------------------------------------- helpers */

  /** ceil(log2(n)) — the minimum bits that represent values in [0, n). */
  function bitLen(n) {
    var b = 0;
    while ((1 << b) < n) b++;
    return b;
  }

  /** Closing row for a do { … } while ( … ) loop opened with group() + depth++. */
  function closeLoop(r, text) {
    if (r.depth > 0) r.depth--;
    r.rows.push({
      name: text, syntax: '', bits: '', value: '', note: '',
      offset: r.base + Math.floor(r.bitPos() / 8), depth: r.depth,
      group: true, closing: true
    });
  }

  function functionBlock(r, name) {
    r.group(name + '( )');
    r.depth++;
  }

  /* ------------------------------------------- complexity estimation header */

  /** define_vop_complexity_estimation_header() — VOL-level flags. */
  function defineVopComplexityEstimationHeader(r, info) {
    functionBlock(r, 'define_vop_complexity_estimation_header');
    var method = r.u('estimation_method', 2);
    info.estimationMethod = method;
    var ce = info.ce = {};
    if (method === 0 || method === 1) {
      r.cond('estimation_method == 0 || estimation_method == 1');

      var shapeD = r.u('shape_complexity_estimation_disable', 1);
      ce.shapeDisable = shapeD;
      if (!shapeD) {
        r.cond('!shape_complexity_estimation_disable');
        ce.opaque        = r.u('opaque', 1);
        ce.transparent   = r.u('transparent', 1);
        ce.intra_cae     = r.u('intra_cae', 1);
        ce.inter_cae     = r.u('inter_cae', 1);
        ce.no_update     = r.u('no_update', 1);
        ce.upsampling    = r.u('upsampling', 1);
        r.endBlock();
      }

      var tex1D = r.u('texture_complexity_estimation_set_1_disable', 1);
      ce.texture1Disable = tex1D;
      if (!tex1D) {
        r.cond('!texture_complexity_estimation_set_1_disable');
        ce.intra_blocks      = r.u('intra_blocks', 1);
        ce.inter_blocks      = r.u('inter_blocks', 1);
        ce.inter4v_blocks    = r.u('inter4v_blocks', 1);
        ce.not_coded_blocks  = r.u('not_coded_blocks', 1);
        r.endBlock();
      }

      r.u('marker_bit', 1);

      var tex2D = r.u('texture_complexity_estimation_set_2_disable', 1);
      ce.texture2Disable = tex2D;
      if (!tex2D) {
        r.cond('!texture_complexity_estimation_set_2_disable');
        ce.dct_coefs   = r.u('dct_coefs', 1);
        ce.dct_lines   = r.u('dct_lines', 1);
        ce.vlc_symbols = r.u('vlc_symbols', 1);
        ce.vlc_bits    = r.u('vlc_bits', 1);
        r.endBlock();
      }

      var mcD = r.u('motion_compensation_complexity_disable', 1);
      ce.motionDisable = mcD;
      if (!mcD) {
        r.cond('!motion_compensation_complexity_disable');
        ce.apm              = r.u('apm', 1);
        ce.npm              = r.u('npm', 1);
        ce.interpolate_mc_q = r.u('interpolate_mc_q', 1);
        ce.forw_back_mc_q   = r.u('forw_back_mc_q', 1);
        ce.halfpel2         = r.u('halfpel2', 1);
        ce.halfpel4         = r.u('halfpel4', 1);
        r.endBlock();
      }

      r.u('marker_bit', 1);

      if (method === 1) {
        r.cond('estimation_method == 1');
        var v2D = r.u('version2_complexity_estimation_disable', 1);
        ce.version2Disable = v2D;
        if (!v2D) {
          r.cond('!version2_complexity_estimation_disable');
          ce.sadct     = r.u('sadct', 1);
          ce.quarterpel = r.u('quarterpel', 1);
          r.endBlock();
        }
        r.endBlock();
      }

      r.endBlock();
    }
    r.endBlock();
  }

  /** read_vop_complexity_estimation_header() — VOP-level DCECS values. */
  function readVopComplexityEstimationHeader(r, vol, typeCode) {
    functionBlock(r, 'read_vop_complexity_estimation_header');
    var ce = (vol && vol.ce) || {};
    var method = vol && vol.estimationMethod;
    if (method === 0 || method === 1) {
      r.cond('estimation_method == 0 || estimation_method == 1');

      function val(name, flag, bits) {
        if (!flag) return;
        r.cond(name);
        r.u('dcecs_' + name, bits || 8);
        r.endBlock();
      }

      if (typeCode === 0) {                     /* I */
        r.cond('vop_coding_type == "I"');
        val('opaque', ce.opaque); val('transparent', ce.transparent);
        val('intra_cae', ce.intra_cae); val('inter_cae', ce.inter_cae);
        val('no_update', ce.no_update); val('upsampling', ce.upsampling);
        val('intra_blocks', ce.intra_blocks); val('not_coded_blocks', ce.not_coded_blocks);
        val('dct_coefs', ce.dct_coefs); val('dct_lines', ce.dct_lines);
        val('vlc_symbols', ce.vlc_symbols); val('vlc_bits', ce.vlc_bits, 4);
        val('sadct', ce.sadct);
        r.endBlock();
      } else if (typeCode === 1) {              /* P */
        r.cond('vop_coding_type == "P"');
        val('opaque', ce.opaque); val('transparent', ce.transparent);
        val('intra_cae', ce.intra_cae); val('inter_cae', ce.inter_cae);
        val('no_update', ce.no_update); val('upsampling', ce.upsampling);
        val('intra_blocks', ce.intra_blocks); val('not_coded_blocks', ce.not_coded_blocks);
        val('dct_coefs', ce.dct_coefs); val('dct_lines', ce.dct_lines);
        val('vlc_symbols', ce.vlc_symbols); val('vlc_bits', ce.vlc_bits, 4);
        val('inter_blocks', ce.inter_blocks); val('inter4v_blocks', ce.inter4v_blocks);
        val('apm', ce.apm); val('npm', ce.npm);
        val('forw_back_mc_q', ce.forw_back_mc_q);
        val('halfpel2', ce.halfpel2); val('halfpel4', ce.halfpel4);
        val('sadct', ce.sadct); val('quarterpel', ce.quarterpel);
        r.endBlock();
      } else if (typeCode === 2) {              /* B */
        r.cond('vop_coding_type == "B"');
        val('opaque', ce.opaque); val('transparent', ce.transparent);
        val('intra_cae', ce.intra_cae); val('inter_cae', ce.inter_cae);
        val('no_update', ce.no_update); val('upsampling', ce.upsampling);
        val('intra_blocks', ce.intra_blocks); val('not_coded_blocks', ce.not_coded_blocks);
        val('dct_coefs', ce.dct_coefs); val('dct_lines', ce.dct_lines);
        val('vlc_symbols', ce.vlc_symbols); val('vlc_bits', ce.vlc_bits, 4);
        val('inter_blocks', ce.inter_blocks); val('inter4v_blocks', ce.inter4v_blocks);
        val('apm', ce.apm); val('npm', ce.npm);
        val('forw_back_mc_q', ce.forw_back_mc_q);
        val('halfpel2', ce.halfpel2); val('halfpel4', ce.halfpel4);
        val('interpolate_mc_q', ce.interpolate_mc_q);
        val('sadct', ce.sadct); val('quarterpel', ce.quarterpel);
        r.endBlock();
      } else if (typeCode === 3) {              /* S with a static sprite */
        r.cond('vop_coding_type == "S" && sprite_enable == "static"');
        val('intra_blocks', ce.intra_blocks); val('not_coded_blocks', ce.not_coded_blocks);
        val('dct_coefs', ce.dct_coefs); val('dct_lines', ce.dct_lines);
        val('vlc_symbols', ce.vlc_symbols); val('vlc_bits', ce.vlc_bits, 4);
        val('inter_blocks', ce.inter_blocks); val('inter4v_blocks', ce.inter4v_blocks);
        val('apm', ce.apm); val('npm', ce.npm);
        val('forw_back_mc_q', ce.forw_back_mc_q);
        val('halfpel2', ce.halfpel2); val('halfpel4', ce.halfpel4);
        val('interpolate_mc_q', ce.interpolate_mc_q);
        val('sadct', ce.sadct); val('quarterpel', ce.quarterpel);
        r.endBlock();
      }

      r.endBlock();
    }
    r.endBlock();
  }

  /* ------------------------------------------------------------ VOL header */

  /**
   * video_object_layer: geometry, timing, coding tools and the complexity
   * estimation flags that the VOP header later depends on.
   */
  function parseVOL(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var info = {
      verid: 1, shape: 0, interlaced: 0, spriteEnable: 0,
      newpredEnable: 0, reducedResolutionVopEnable: 0,
      complexityEstimationDisable: 1, estimationMethod: null, ce: null,
      scalability: 0, enhancementType: 0, dataPartitioned: 0,
      reversibleVlc: 0, newpredEnable: 0, quantPrecision: 5, bitsPerPixel: 8,
      quarterSample: 0, lowLatencySprite: 0
    };

    r.u('random_accessible_vol', 1);
    var objType = r.u('video_object_type_indication', 8);
    r.note(VO_TYPE_NAMES[objType] || 'Reserved');

    if (objType === 0x12) {
      /* FGS layers use a dedicated, much shorter header (14496-2 §6.2.3). */
      r.cond('video_object_type_indication == "Fine Granularity Scalable"');
      var fgsLayer = r.u('fgs_layer_type', 2);
      r.note(['FGS', 'FGST', 'combined', 'reserved'][fgsLayer] || '');
      r.u('video_object_layer_priority', 3);
      var parF = r.u('aspect_ratio_info', 4);
      r.note(ASPECT_RATIOS[parF] || 'reserved');
      if (parF === 15) {
        r.cond('aspect_ratio_info == 15 (extended PAR)');
        r.u('par_width', 8);
        r.u('par_height', 8);
        r.endBlock();
      }
      var ctlF = r.u('vol_control_parameters', 1);
      if (ctlF) {
        r.cond('vol_control_parameters');
        var cfF = r.u('chroma_format', 2);
        r.note(['reserved', '4:2:0', '4:2:2', '4:4:4'][cfF] || '');
        r.u('low_delay', 1);
        r.endBlock();
      }
      r.u('marker_bit', 1);
      info.vopTimeIncrementResolution = r.u('vop_time_increment_resolution', 16);
      r.u('marker_bit', 1);
      var fixedF = r.u('fixed_vop_rate', 1);
      var incF = bitLen(info.vopTimeIncrementResolution || 1);
      if (fixedF && incF) {
        r.cond('fixed_vop_rate');
        r.u('fixed_vop_time_increment', incF);
        r.endBlock();
      }
      r.u('marker_bit', 1);
      info.width = r.u('video_object_layer_width', 13);
      r.u('marker_bit', 1);
      info.height = r.u('video_object_layer_height', 13);
      r.u('marker_bit', 1);
      info.interlaced = r.u('interlaced', 1);
      r.group('FGS layer header …');
      r.rows[r.rows.length - 1].note = 'FGS-specific fields are not expanded';
      r.endBlock();
      info.fgs = true;
      info.timeIncrementBits = incF;
      return {
        tables: [MA.synSection('video_object_layer (FGS)',
          info.width + ' × ' + info.height, r.rows)],
        info: info
      };
    }

    var hasId = r.u('is_object_layer_identifier', 1);
    var verid = 1;
    if (hasId) {
      r.cond('is_object_layer_identifier');
      verid = r.u('video_object_layer_verid', 4);
      r.u('video_object_layer_priority', 3);
      r.endBlock();
    }
    info.verid = verid;

    var par = r.u('aspect_ratio_info', 4);
    r.note(ASPECT_RATIOS[par] || 'reserved');
    if (par === 15) {
      r.cond('aspect_ratio_info == 15 (extended PAR)');
      r.u('par_width', 8);
      r.u('par_height', 8);
      r.endBlock();
    }

    var hasCtl = r.u('vol_control_parameters', 1);
    if (hasCtl) {
      r.cond('vol_control_parameters');
      var cf = r.u('chroma_format', 2);
      r.note(['reserved', '4:2:0', '4:2:2', '4:4:4'][cf] || '');
      var lowDelay = r.u('low_delay', 1);
      var hasVbv = r.u('vbv_parameters', 1);
      if (hasVbv) {
        r.cond('vbv_parameters');
        r.u('first_half_bit_rate', 15); r.u('marker_bit', 1);
        r.u('latter_half_bit_rate', 15); r.u('marker_bit', 1);
        r.u('first_half_vbv_buffer_size', 15); r.u('marker_bit', 1);
        r.u('latter_half_vbv_buffer_size', 3);
        r.u('first_half_vbv_occupancy', 11); r.u('marker_bit', 1);
        r.u('latter_half_vbv_occupancy', 15); r.u('marker_bit', 1);
        r.endBlock();
      }
      info.lowDelay = lowDelay;
      r.endBlock();
    }

    var shape = r.u('video_object_layer_shape', 2);
    r.note(SHAPES[shape] || '');
    info.shape = shape;
    if (shape === 3 && verid !== 1) {
      r.cond('video_object_layer_shape == "grayscale" && video_object_layer_verid != 1');
      info.shapeExtension = r.u('video_object_layer_shape_extension', 4);
      r.endBlock();
    }

    r.u('marker_bit', 1);
    var tir = r.u('vop_time_increment_resolution', 16);
    r.note(tir + ' ticks/s');
    r.u('marker_bit', 1);
    var fixedRate = r.u('fixed_vop_rate', 1);
    var fixedBits = bitLen(tir || 1);
    if (fixedRate && fixedBits) {
      r.cond('fixed_vop_rate');
      r.u('fixed_vop_time_increment', fixedBits);
      r.endBlock();
    }
    /* vop_time_increment is 1 bit when the resolution is 1 (§6.3.5). */
    var vopIncBits = tir <= 1 ? 1 : bitLen(tir);

    var width = null, height = null, interlaced = 0, sprite = 0;
    if (shape !== 2) {                     /* not "binary only" */
      r.cond('video_object_layer_shape != "binary only"');
      if (shape === 0) {
        r.cond('video_object_layer_shape == "rectangular"');
        r.u('marker_bit', 1);
        width = r.u('video_object_layer_width', 13);
        r.u('marker_bit', 1);
        height = r.u('video_object_layer_height', 13);
        r.u('marker_bit', 1);
        r.endBlock();
      }

      interlaced = r.u('interlaced', 1);
      r.u('obmc_disable', 1);

      var spriteBits = verid === 1 ? 1 : 2;
      sprite = r.u('sprite_enable', spriteBits);
      r.note((verid === 1 ? SPRITE_NAMES_1BIT : SPRITE_NAMES_2BIT)[sprite] || '');

      if (sprite === 1 || sprite === 2) {
        r.cond('sprite_enable == "static" || sprite_enable == "GMC"');
        if (sprite !== 2) {
          r.cond('sprite_enable != "GMC"');
          r.u('sprite_width', 13); r.u('marker_bit', 1);
          r.u('sprite_height', 13); r.u('marker_bit', 1);
          r.u('sprite_left_coordinate', 13); r.u('marker_bit', 1);
          r.u('sprite_top_coordinate', 13); r.u('marker_bit', 1);
          r.endBlock();
        }
        info.noOfSpriteWarpingPoints = r.u('no_of_sprite_warping_points', 6);
        r.u('sprite_warping_accuracy', 2);
        info.spriteBrightnessChange = r.u('sprite_brightness_change', 1);
        if (sprite !== 2) {
          r.cond('sprite_enable != "GMC"');
          info.lowLatencySprite = r.u('low_latency_sprite_enable', 1);
          r.endBlock();
        }
        r.endBlock();
      }

      if (verid !== 1 && shape !== 0) {
        r.cond('video_object_layer_verid != 1 && video_object_layer_shape != "rectangular"');
        r.u('sadct_disable', 1);
        r.endBlock();
      }

      var not8 = r.u('not_8_bit', 1);
      if (not8) {
        r.cond('not_8_bit');
        info.quantPrecision = r.u('quant_precision', 4);
        info.bitsPerPixel = r.u('bits_per_pixel', 4);
        r.endBlock();
      }

      if (shape === 3) {
        r.cond('video_object_layer_shape == "grayscale"');
        r.u('no_gray_quant_update', 1);
        r.u('composition_method', 1);
        r.u('linear_composition', 1);
        r.endBlock();
      }

      var quantType = r.u('quant_type', 1);
      if (quantType) {
        r.cond('quant_type');
        var loadIntra = r.u('load_intra_quant_mat', 1);
        if (loadIntra) {
          r.cond('load_intra_quant_mat');
          r.group('for ( i = 0; i < 64; i++ ) {');
          r.depth++;
          r.u('intra_quant_mat[i]', 8, '64-entry matrix');
          r.skip(8 * 63);
          closeLoop(r, '}');
          r.endBlock();
        }
        var loadNonIntra = r.u('load_nonintra_quant_mat', 1);
        if (loadNonIntra) {
          r.cond('load_nonintra_quant_mat');
          r.group('for ( i = 0; i < 64; i++ ) {');
          r.depth++;
          r.u('nonintra_quant_mat[i]', 8, '64-entry matrix');
          r.skip(8 * 63);
          closeLoop(r, '}');
          r.endBlock();
        }
        r.endBlock();
      }

      if (verid !== 1) {
        r.cond('video_object_layer_verid != 1');
        info.quarterSample = r.u('quarter_sample', 1);
        r.endBlock();
      }

      var ceDisable = r.u('complexity_estimation_disable', 1);
      info.complexityEstimationDisable = ceDisable;
      if (!ceDisable) defineVopComplexityEstimationHeader(r, info);

      r.u('resync_marker_disable', 1);

      var dataPart = r.u('data_partitioned', 1);
      info.dataPartitioned = dataPart;
      if (dataPart) {
        r.cond('data_partitioned');
        info.reversibleVlc = r.u('reversible_vlc', 1);
        r.endBlock();
      }

      if (verid !== 1) {
        r.cond('video_object_layer_verid != 1');
        var newpred = r.u('newpred_enable', 1);
        info.newpredEnable = newpred;
        if (newpred) {
          r.cond('newpred_enable');
          r.u('requested_upstream_message_type', 2);
          r.u('newpred_segment_type', 1);
          r.endBlock();
        }
        info.reducedResolutionVopEnable = r.u('reduced_resolution_vop_enable', 1);
        r.endBlock();
      }

      var scalability = r.u('scalability', 1);
      info.scalability = scalability;
      if (scalability) {
        r.cond('scalability');
        var hierarchy = r.u('hierarchy_type', 1);
        r.u('ref_layer_id', 4);
        r.u('ref_layer_sampling_direc', 1);
        r.u('hor_sampling_factor_n', 5);
        r.u('hor_sampling_factor_m', 5);
        r.u('vert_sampling_factor_n', 5);
        r.u('vert_sampling_factor_m', 5);
        var enhancement = r.u('enhancement_type', 1);
        info.enhancementType = enhancement;
        if (shape === 1 && hierarchy === 0) {
          r.cond('video_object_layer_shape == "binary" && hierarchy_type == 0');
          r.u('use_ref_shape', 1);
          r.u('use_ref_texture', 1);
          r.u('shape_hor_sampling_factor_n', 5);
          r.u('shape_hor_sampling_factor_m', 5);
          r.u('shape_vert_sampling_factor_n', 5);
          r.u('shape_vert_sampling_factor_m', 5);
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
    } else {
      /* binary-only shape: a reduced tool set */
      r.cond('video_object_layer_shape == "binary only"');
      if (verid !== 1) {
        r.cond('video_object_layer_verid != 1');
        var scal2 = r.u('scalability', 1);
        info.scalability = scal2;
        if (scal2) {
          r.cond('scalability');
          r.u('ref_layer_id', 4);
          r.u('shape_hor_sampling_factor_n', 5);
          r.u('shape_hor_sampling_factor_m', 5);
          r.u('shape_vert_sampling_factor_n', 5);
          r.u('shape_vert_sampling_factor_m', 5);
          r.endBlock();
        }
        r.endBlock();
      }
      r.u('resync_marker_disable', 1);
      r.endBlock();
    }

    info.width = width;
    info.height = height;
    info.interlaced = interlaced;
    info.spriteEnable = sprite;
    info.timeIncrementResolution = tir;
    info.vopTimeIncrementResolution = tir;
    info.timeIncrementBits = vopIncBits;
    info.fixedVopRate = !!fixedRate;

    return {
      tables: [MA.synSection('video_object_layer',
        (width ? width + ' × ' + height : SHAPES[shape] || '') +
        (tir ? ', ' + tir + ' ticks/s' : '') +
        (interlaced ? ', interlaced' : ''),
        r.rows)],
      info: info
    };
  }

  /* ------------------------------------------------------------ VOP header */

  /**
   * vop_start: coding type, timestamps and the header flags the VOL enables.
   * Parsing stops where the macroblock/motion data begins (`motion_shape_texture()`).
   */
  function parseVop(bytes, base, vol) {
    vol = vol || {};
    var r = new SR(bytes, { base: base, epb: false });
    var typeCode = r.u('vop_coding_type', 2);
    var typeName = VOP_TYPES[typeCode] || '?';
    r.note(typeName + ' VOP');

    r.group('do {');
    r.depth++;
    var modulo = 0, guard = 0;
    do {
      modulo = r.u('modulo_time_base', 1);
    } while (modulo && guard++ < 64 && r.bitsLeft() > 0);
    closeLoop(r, '} while ( modulo_time_base != 0 )');

    r.u('marker_bit', 1);

    var incBits = vol.timeIncrementBits;
    if (incBits) {
      var inc = r.u('vop_time_increment', incBits);
      if (vol.timeIncrementResolution) {
        r.note('+' + (inc / vol.timeIncrementResolution).toFixed(3) + ' s');
      }
    } else {
      r.rows.push({
        name: 'vop_time_increment', syntax: 'u(v)', bits: 0,
        value: '—', note: 'width unknown — no VOL seen yet',
        offset: base + Math.floor(r.bitPos() / 8), depth: r.depth
      });
    }

    r.u('marker_bit', 1);

    var coded = r.u('vop_coded', 1);
    if (!coded) {
      r.note('not coded (skipped VOP)');
      return { tables: [MA.synSection('vop_start', typeName + ' VOP', r.rows)],
               info: { type: typeName, coded: false } };
    }

    var shape = vol.shape == null ? 0 : vol.shape;      /* default rectangular */
    var verid = vol.verid || 1;

    if (vol.newpredEnable) {
      r.cond('newpred_enable');
      var idBits = Math.min((incBits || 0) + 3, 15);
      r.u('vop_id', idBits);
      var predInd = r.u('vop_id_for_prediction_indication', 1);
      if (predInd) {
        r.cond('vop_id_for_prediction_indication');
        r.u('vop_id_for_prediction', idBits);
        r.endBlock();
      }
      r.u('marker_bit', 1);
      r.endBlock();
    }

    if (shape !== 2 && (typeCode === 1 || (typeCode === 3 && vol.spriteEnable === 2))) {
      r.cond('video_object_layer_shape != "binary only" && ' +
        '(vop_coding_type == "P" || (vop_coding_type == "S" && sprite_enable == "GMC"))');
      r.u('vop_rounding_type', 1);
      r.endBlock();
    }

    if (vol.reducedResolutionVopEnable && shape === 0 && (typeCode === 1 || typeCode === 0)) {
      r.cond('reduced_resolution_vop_enable && video_object_layer_shape == "rectangular" && ' +
        '(vop_coding_type == "P" || vop_coding_type == "I")');
      r.u('vop_reduced_resolution', 1);
      r.endBlock();
    }

    if (shape !== 0) {
      r.cond('video_object_layer_shape != "rectangular"');
      if (!(vol.spriteEnable === 1 && typeCode === 0)) {
        r.cond('!(sprite_enable == "static" && vop_coding_type == "I")');
        r.u('vop_width', 13); r.u('marker_bit', 1);
        r.u('vop_height', 13); r.u('marker_bit', 1);
        r.u('vop_horizontal_mc_spatial_ref', 13); r.u('marker_bit', 1);
        r.u('vop_vertical_mc_spatial_ref', 13); r.u('marker_bit', 1);
        r.endBlock();
      }
      if (shape !== 2 && vol.scalability && vol.enhancementType) {
        r.cond('video_object_layer_shape != "binary only" && scalability && enhancement_type');
        r.u('background_composition', 1);
        r.endBlock();
      }
      r.u('change_conv_ratio_disable', 1);
      var alpha = r.u('vop_constant_alpha', 1);
      if (alpha) {
        r.cond('vop_constant_alpha');
        r.u('vop_constant_alpha_value', 8);
        r.endBlock();
      }
      r.endBlock();
    }

    if (shape !== 2 && !vol.complexityEstimationDisable) {
      readVopComplexityEstimationHeader(r, vol, typeCode);
    }

    if (shape !== 2) {
      r.cond('video_object_layer_shape != "binary only"');
      r.u('intra_dc_vlc_thr', 3);
      if (vol.interlaced) {
        r.cond('interlaced');
        r.u('top_field_first', 1);
        r.u('alternate_vertical_scan_flag', 1);
        r.endBlock();
      }
      r.endBlock();

      if ((vol.spriteEnable === 1 || vol.spriteEnable === 2) && typeCode === 3) {
        r.cond('(sprite_enable == "static" || sprite_enable == "GMC") && vop_coding_type == "S"');
        r.group('sprite_trajectory( )');
        r.rows[r.rows.length - 1].note =
          (vol.noOfSpriteWarpingPoints || 0) + ' warping points';
        r.endBlock();
        if (vol.spriteBrightnessChange) {
          r.cond('sprite_brightness_change');
          r.group('brightness_change_factor( )');
          r.endBlock();
        }
        r.rows.push({ name: 'sprite_transmit_mode / decode_sprite_piece( )', syntax: '',
          bits: '', value: 'not expanded', note: 'static sprite payload',
          offset: base + Math.floor(r.bitPos() / 8), depth: r.depth });
        r.endBlock();
      }

      var qpBits = vol.quantPrecision || 5;
      r.u('vop_quant', qpBits);
      if (shape === 3) {
        r.group('for ( i = 0; i < aux_comp_count; i++ ) {');
        r.depth++;
        r.rows.push({ name: 'vop_alpha_quant[i]', syntax: 'u(6)', bits: 6,
          value: '—', note: 'auxiliary components', offset: r.base +
          Math.floor(r.bitPos() / 8), depth: r.depth });
        closeLoop(r, '}');
      }
      if (typeCode !== 0) r.u('vop_fcode_forward', 3);
      if (typeCode === 2) r.u('vop_fcode_backward', 3);
      r.group('motion_shape_texture( )');
      r.rows[r.rows.length - 1].note = 'macroblock layer — not expanded';
    } else {
      r.group('combined_motion_shape_texture( )');
      r.rows[r.rows.length - 1].note = 'macroblock layer — not expanded';
    }

    return {
      tables: [MA.synSection('vop_start', typeName + ' VOP', r.rows)],
      info: { type: typeName, coded: true }
    };
  }

  /* -------------------------------------------------- VOS / VO / GOV headers */

  function parseVosStart(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var pal = r.u('profile_and_level_indication', 8);
    r.note(palName(pal));
    return {
      tables: [MA.synSection('visual_object_sequence_start', palName(pal), r.rows)],
      info: { pal: pal, profile: palName(pal) }
    };
  }

  function parseVisualObject(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var hasId = r.u('is_visual_object_identifier', 1);
    if (hasId) {
      r.cond('is_visual_object_identifier');
      r.u('visual_object_verid', 4);
      r.u('visual_object_priority', 3);
      r.endBlock();
    }
    var t = r.u('visual_object_type', 4);
    r.note(VISUAL_OBJECT_TYPES[t] || 'reserved');
    if (t === 1 || t === 2) {
      r.cond('visual_object_type == "video ID" || visual_object_type == "still texture ID"');
      functionBlock(r, 'video_signal_type');
      var present = r.u('video_signal_type', 1);
      if (present) {
        r.cond('video_signal_type');
        var fmt = r.u('video_format', 3);
        r.note(['component', 'PAL', 'NTSC', 'SECAM', 'MAC', 'unspecified', 'reserved', 'reserved'][fmt] || '');
        r.u('video_range', 1);
        var cd = r.u('colour_description', 1);
        if (cd) {
          r.cond('colour_description');
          r.u('colour_primaries', 8);
          r.u('transfer_characteristics', 8);
          r.u('matrix_coefficients', 8);
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
      r.endBlock();
    }
    return { tables: [MA.synSection('visual_object', '', r.rows)] };
  }

  function parseGov(bytes, base) {
    var r = new SR(bytes, { base: base, epb: false });
    var tc = r.u('time_code', 18);
    var hh = tc >> 13, mm = (tc >> 7) & 0x3F, ss = tc & 0x3F;
    r.note(MA.pad(hh, 2) + ':' + MA.pad(mm, 2) + ':' + MA.pad(ss, 2));
    r.u('closed_gov', 1);
    r.u('broken_link', 1);
    return { tables: [MA.synSection('group_of_vop_start', '', r.rows)] };
  }

  /* ------------------------------------------------------------- assembly */

  function unitName(code) {
    if (code <= 0x1F) return 'video_object_start';
    if (code >= 0x20 && code <= 0x2F) return 'video_object_layer_start';
    switch (code) {
      case 0xB0: return 'visual_object_sequence_start';
      case 0xB1: return 'visual_object_sequence_end';
      case 0xB2: return 'user_data';
      case 0xB3: return 'group_of_vop_start';
      case 0xB5: return 'visual_object';
      case 0xB6: return 'vop_start';
      default: return 'reserved_0x' + code.toString(16);
    }
  }

  /**
   * Syntax tables for one MPEG-4 Visual access unit. Works for both TS PES
   * payloads and MP4/MKV samples — the sample content is start-code framed in
   * every container, so `spec.lengthSize`/`spec.annexB` are ignored.
   */
  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var base = spec.base || 0;
    var ctx = spec.ctx || (spec.ctx = {});
    var tables = [];
    var units = MA.annexBUnits(payload, payload.length);
    var maxUnits = 64;
    var seenVol = false;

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
        if (code === 0xB6) {
          var vop = parseVop(body, ubase + 1, ctx.vol);
          vop.tables[0].rows.unshift(scRow);
          tables.push(vop.tables[0]);
        } else if (code >= 0x20 && code <= 0x2F) {
          var vol = parseVOL(body, ubase + 1);
          vol.tables[0].rows.unshift(scRow);
          if (!seenVol) {                     /* one VOL per panel is enough */
            seenVol = true;
            ctx.vol = vol.info;
            tables.push(vol.tables[0]);
          }
        } else if (code === 0xB0) {
          var vos = parseVosStart(body, ubase + 1);
          vos.tables[0].rows.unshift(scRow);
          ctx.profile = vos.info.profile;
          tables.push(vos.tables[0]);
        } else if (code === 0xB3) {
          var gov = parseGov(body, ubase + 1);
          gov.tables[0].rows.unshift(scRow);
          tables.push(gov.tables[0]);
        } else if (code === 0xB5) {
          var vis = parseVisualObject(body, ubase + 1);
          vis.tables[0].rows.unshift(scRow);
          tables.push(vis.tables[0]);
        } else if (code <= 0x1F) {
          tables.push(MA.synSection('video_object_start', '', [scRow, {
            name: 'video_object_id', syntax: 'u(5)', bits: 5,
            value: code, note: 'last 5 bits of the start code',
            offset: ubase + 1, depth: 0
          }]));
        } else if (code === 0xB2) {
          /* user_data: encoders sign here — show it as text when printable. */
          var text = '';
          for (var k = 0; k < body.length && k < 64; k++) {
            var c = body[k];
            if (c >= 0x20 && c <= 0x7e) text += String.fromCharCode(c);
            else if (c !== 0) { text = ''; break; }
          }
          tables.push(MA.synSection('user_data', '', [scRow, {
            name: 'user_data', syntax: '', bits: '',
            value: text ? '"' + text + '"' : (body.length + ' bytes'),
            note: '', offset: ubase + 1, depth: 0
          }]));
        } else {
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
   * Keyframe/type probe for containers: the vop_coding_type of the first
   * vop_start unit in `bytes` ('I' | 'P' | 'B' | 'S' | null).
   */
  function firstVopType(bytes) {
    var units = MA.annexBUnits(bytes, bytes.length);
    for (var i = 0; i < units.length; i++) {
      if (bytes[units[i].start] !== 0xB6) continue;
      var b = units[i].start + 1;
      if (b >= units[i].end || b >= bytes.length) continue;
      return VOP_TYPES[bytes[b] >> 6] || null;
    }
    return null;
  }

  MA.registerCodec('mpeg4', {
    id: 'mpeg4',
    name: 'MPEG-4 Visual',
    palName: palName,
    parseVOL: parseVOL,
    parseVop: parseVop,
    firstVopType: firstVopType,
    buildSampleSyntax: buildSampleSyntax
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
