/* ============================================================================
 * MediaAnalyzer — js/codecs/hdr-sei.js
 *
 * Shared SEI engine for H.264 / H.265 / H.266.
 *
 * The three standards use one global payloadType namespace (FFmpeg sei.h:
 * "a common namespace between H.264, H.265 and H.266"), but the *payload
 * syntax* of several types is codec-dependent. Reference syntax tables:
 *
 *   ITU-T H.264 V16 (06/2026)  Annex D, D.1.1 / D.1.2 … D.1.39
 *   ITU-T H.265 V11 (01/2026)  Annex D, D.2.1 / D.2.2 … D.2.49
 *   ITU-T H.266 V4  (01/2026)  Annex D, D.2.1 / D.3 … D.10
 *   ITU-T H.274 V4 (VSEI)      generic SEI messages used by reference
 *
 * Consequently this module does three things:
 *   1. sei_rbsp()/sei_message() byte syntax — 0xFF-continued payloadType /
 *      payloadSize over an already-unescaped RBSP, several messages per NAL,
 *      rbsp_trailing_bits termination, prefix/suffix awareness, EPB-aware
 *      absolute offsets, and safe skipping of reserved types (H.266 D.2.2).
 *   2. A codec-aware payload decoder registry: 'h264:6' etc. overrides
 *      'common:6'. Same number, different syntax is handled explicitly.
 *   3. HDR dynamic/static metadata decoders (ST 2086, CLLI, ST 2094-10/40,
 *      SL-HDR, HDR Vivid, …) plus the track summary used by the UI.
 *
 * Public API (MA.hdrSEI, also aliased as MA.sei):
 *   parseSEI(rbsp, base, codec, opts) -> {tables, info, messages}
 *   decodeMessage(ctx, type, start, size) -> {rows, info, tables}
 *   decodePayload(type, data, start, size, base) -> {rows, hdr}   (legacy HDR)
 *   merge(a, b), summarize(hdr, colour), transferName(v)
 *   namesFor(codec), payloadName(codec, type), PAYLOAD_TYPES, TRANSFER_CHARACTERISTICS
 * ==========================================================================*/
(function (global) {
  'use strict';
  var MA = global.MA || {};

  /* H.273 transfer characteristics (Table 3) — shared by VUI and SEI 147. */
  var TRANSFER = {
    1: 'BT.709', 2: 'Unspecified', 4: 'BT.470 System M', 5: 'BT.470 System B/G',
    6: 'BT.601', 7: 'SMPTE 240M', 8: 'Linear', 9: 'Logarithmic (100:1)',
    10: 'Logarithmic (316.2:1)', 11: 'xvYCC', 12: 'BT.1361', 13: 'sRGB',
    14: 'BT.2020 10-bit', 15: 'BT.2020 12-bit', 16: 'SMPTE ST 2084 (PQ)',
    17: 'SMPTE ST 428-1', 18: 'ARIB STD-B67 (HLG)'
  };
  var PRIMARIES_NAMES = ['R', 'G', 'B'];
  var SL_HDR1_BLOCK_NAMES = {
    1: 'Content Range (min/max/avg PQ)',
    2: 'Trim Pass (tone mapping)',
    3: 'PQ offsets',
    4: 'Transfer function PQ mean/stdev',
    5: 'Active area'
  };
  var PIC_STRUCT = ['frame', 'top field', 'bottom field', 'top+bottom field',
                    'top, bottom, top field', 'top, bottom, top rep.',
                    'top, bottom, top rep., bottom', 'top, bottom, top+bottom rep.',
                    'top rep., bottom', 'top rep., bottom rep.', 'frame doubling',
                    'frame tripling'];
  var SCAN_TYPE = { 0: 'progressive', 1: 'interlaced', 2: 'unknown', 3: 'reserved' };
  var HASH_TYPE = { 0: 'MD5 (16 bytes)', 1: 'CRC (2 bytes)', 2: 'checksum (4 bytes)' };
  var FP_TYPE = ['checkerboard', 'column interleaving', 'row interleaving',
                 'side-by-side', 'top-bottom', 'frame sequential',
                 'reserved (6)', 'reserved (7)'];
  var MANIFEST_DESC = { 0: 'no SEI messages of this type', 1: 'necessary',
                        2: 'unnecessary', 3: 'undetermined' };

  function transferName(v) { return TRANSFER[v] || ('reserved / unknown (' + v + ')'); }
  function isPQ(name) { return name && /ST 2084/.test(name); }
  function isHLG(name) { return name && /STD-B67|HLG/.test(name); }
  function fmt4(v) { return Number(v).toFixed(4); }
  function setOf(list) { var o = {}; for (var i = 0; i < list.length; i++) o[list[i]] = 1; return o; }

  /* ---------------------------------------------------------------------- */
  /* payloadType namespace.                                                 */
  /* Names from H.264 V16 D.1.1, H.265 V11 D.2.1, H.266 V4 D.2.1 (which     */
  /* includes the H.274 V4 additions) and FFmpeg libavcodec/sei.h.          */
  /* spec: 'vsei' = syntax owned by H.274 VSEI; 'codec' = syntax differs     */
  /* between the three codecs; 'annex' = extension annex of AVC/HEVC.       */
  /* ---------------------------------------------------------------------- */
  var PAYLOAD_TYPES = {
    0:   ['buffering_period', 'codec'],
    1:   ['pic_timing', 'codec'],
    2:   ['pan_scan_rect', 'codec'],
    3:   ['filler_payload', 'vsei'],
    4:   ['user_data_registered_itu_t_t35', 'vsei'],
    5:   ['user_data_unregistered', 'vsei'],
    6:   ['recovery_point', 'codec'],
    7:   ['dec_ref_pic_marking_repetition', 'avc'],
    8:   ['spare_pic', 'avc'],
    9:   ['scene_info', 'codec'],
    10:  ['sub_seq_info', 'avc'],
    11:  ['sub_seq_layer_characteristics', 'avc'],
    12:  ['sub_seq_characteristics', 'avc'],
    13:  ['full_frame_freeze', 'avc'],
    14:  ['full_frame_freeze_release', 'avc'],
    15:  ['full_frame_snapshot', 'avc'],
    16:  ['progressive_refinement_segment_start', 'avc'],
    17:  ['progressive_refinement_segment_end', 'avc'],
    18:  ['motion_constrained_slice_group_set', 'avc'],
    19:  ['film_grain_characteristics', 'codec'],
    20:  ['deblocking_filter_display_preference', 'avc'],
    21:  ['stereo_video_info', 'avc'],
    22:  ['post_filter_hint', 'codec'],
    23:  ['tone_mapping_info', 'avc'],
    24:  ['scalability_info', 'annex'],
    25:  ['sub_pic_scalable_layer', 'annex'],
    26:  ['non_required_layer_rep', 'annex'],
    27:  ['priority_layer_info', 'annex'],
    28:  ['layers_not_present', 'annex'],
    29:  ['layer_dependency_change', 'annex'],
    30:  ['scalable_nesting', 'annex'],
    31:  ['base_layer_temporal_hrd', 'annex'],
    32:  ['quality_layer_integrity_check', 'annex'],
    33:  ['redundant_pic_property', 'annex'],
    34:  ['tl0_dep_rep_index', 'annex'],
    35:  ['tl_switching_point', 'annex'],
    36:  ['parallel_decoding_info', 'annex'],
    37:  ['mvc_scalable_nesting', 'annex'],
    38:  ['view_scalability_info', 'annex'],
    39:  ['multiview_scene_info', 'annex'],
    40:  ['multiview_acquisition_info', 'annex'],
    41:  ['non_required_view_component', 'annex'],
    42:  ['view_dependency_change', 'annex'],
    43:  ['operation_points_not_present', 'annex'],
    44:  ['base_view_temporal_hrd', 'annex'],
    45:  ['frame_packing_arrangement', 'vsei'],
    46:  ['multiview_view_position', 'annex'],
    47:  ['display_orientation', 'codec'],
    48:  ['mvcd_scalable_nesting', 'annex'],
    49:  ['mvcd_view_scalability_info', 'annex'],
    50:  ['depth_representation_info', 'annex'],
    51:  ['three_dimensional_reference_displays_info', 'annex'],
    52:  ['depth_timing', 'annex'],
    53:  ['depth_sampling_info', 'annex'],
    54:  ['constrained_depth_parameter_set_identifier', 'annex'],
    56:  ['green_metadata', 'external'],
    64:  ['film_grain_characteristics (VSEI)', 'vsei'],
    65:  ['nn_post_filter_activation (VSEI)', 'vsei'],
    128: ['structure_of_pictures_info', 'hevc'],
    129: ['active_parameter_sets', 'codec'],
    130: ['decoding_unit_info', 'codec'],
    131: ['temporal_sub_layer_zero_idx', 'hevc'],
    132: ['decoded_picture_hash', 'vsei'],
    133: ['scalable_nesting', 'codec'],
    134: ['region_refresh_info', 'hevc'],
    135: ['no_display', 'hevc'],
    136: ['time_code', 'hevc'],
    137: ['mastering_display_colour_volume', 'vsei'],
    138: ['segmented_rect_frame_packing_arrangement', 'hevc'],
    139: ['temporal_motion_constrained_tile_sets', 'hevc'],
    140: ['chroma_resampling_filter_hint', 'hevc'],
    141: ['knee_function_info', 'hevc'],
    142: ['colour_remapping_info', 'vsei'],
    143: ['deinterlaced_field_identification', 'hevc'],
    144: ['content_light_level_info', 'vsei'],
    145: ['dependent_rap_indication', 'vsei'],
    146: ['coded_region_completion', 'hevc'],
    147: ['alternative_transfer_characteristics', 'vsei'],
    148: ['ambient_viewing_environment', 'vsei'],
    149: ['content_colour_volume', 'vsei'],
    150: ['equirectangular_projection', 'vsei'],
    151: ['cubemap_projection', 'vsei'],
    152: ['fisheye_video_info', 'hevc'],
    153: ['generalized_cubemap_projection', 'vsei'],
    154: ['sphere_rotation', 'vsei'],
    155: ['regionwise_packing', 'vsei'],
    156: ['omni_viewport', 'vsei'],
    157: ['regional_nesting', 'hevc'],
    158: ['mcts_extraction_info_sets', 'hevc'],
    159: ['mcts_extraction_info_nesting', 'hevc'],
    160: ['layers_not_present (SHVC)', 'hevc'],
    161: ['inter_layer_constrained_tile_sets', 'hevc'],
    162: ['bsp_nesting', 'hevc'],
    163: ['bsp_initial_arrival_time', 'hevc'],
    164: ['sub_bitstream_property', 'hevc'],
    165: ['alpha_channel_info', 'vsei'],
    166: ['overlay_info', 'hevc'],
    167: ['temporal_mv_prediction_constraints', 'hevc'],
    168: ['frame_field_info', 'vsei'],
    176: ['three_dimensional_reference_displays_info', 'hevc'],
    177: ['depth_representation_info', 'vsei'],
    178: ['multiview_scene_info', 'hevc'],
    179: ['multiview_acquisition_info', 'vsei'],
    180: ['multiview_view_position', 'vsei'],
    181: ['alternative_depth_info', 'vsei'],
    200: ['sei_manifest', 'codec'],
    201: ['sei_prefix_indication', 'codec'],
    202: ['annotated_regions', 'vsei'],
    203: ['subpic_level_info', 'vvc'],
    204: ['sample_aspect_ratio_info', 'vsei'],
    205: ['shutter_interval_info', 'vsei'],
    206: ['extended_drap_indication', 'vsei'],
    207: ['constrained_rasl_encoding_indication', 'vvc'],
    208: ['scalability_dimension_info', 'vsei'],
    209: ['vdi_sei_envelope', 'external'],
    210: ['nn_post_filter_characteristics', 'vsei'],
    211: ['nn_post_filter_activation', 'vsei'],
    212: ['phase_indication', 'vsei'],
    213: ['sei_processing_order', 'vsei'],
    214: ['processing_order_nesting', 'vsei'],
    215: ['encoder_optimization_info', 'vsei'],
    216: ['source_picture_timing_info', 'vsei'],
    217: ['object_mask_info', 'vsei'],
    218: ['modality_info', 'vsei'],
    219: ['text_description', 'vsei'],
    220: ['digitally_signed_content_initialization', 'vsei'],
    221: ['digitally_signed_content_selection', 'vsei'],
    222: ['digitally_signed_content_verification', 'vsei'],
    223: ['generative_face_video', 'vsei'],
    224: ['generative_enhancement_face_video', 'vsei'],
    225: ['ai_usage_restrictions_request', 'vsei'],
    226: ['packed_regions_info', 'vsei'],
    227: ['image_format_metadata', 'vsei']
  };

  /* Same number, different name in a particular standard. */
  var CODEC_NAMES = {
    h264: { 15: 'full_frame_snapshot', 33: 'redundant_pic_property',
            45: 'frame_packing_arrangement', 47: 'display_orientation',
            129: 'reserved', 130: 'reserved', 133: 'reserved',
            200: 'sei_manifest', 201: 'sei_prefix_indication' },
    h265: { 15: 'picture_snapshot', 129: 'active_parameter_sets',
            130: 'decoding_unit_info', 133: 'scalable_nesting',
            152: 'fisheye_video_info', 168: 'frame_field_info' },
    h266: { 0: 'buffering_period', 129: 'parameter_sets_inclusion_indication',
            130: 'decoding_unit_info', 133: 'scalable_nesting',
            153: 'generalized_cubemap_projection', 203: 'subpic_level_info' }
  };

  /* sei_payload() dispatch tables — the types whose syntax the codec's
   * Annex D actually defines for PREFIX / SUFFIX SEI NAL units. AVC has one
   * SEI NAL type (6), so its "suffix" set equals its prefix set. */
  var AVC_DISPATCH = [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,
    24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,
    48,49,50,51,52,53,54,56,64,65,137,142,144,147,148,149,150,151,154,155,156,
    181,200,201,202,205,210,211,212,213,214,215,216,218,220,221,222,223,224,225];
  var HEVC_PREFIX = [0,1,2,3,4,5,6,9,15,16,17,19,22,23,45,47,56,128,129,130,131,
    133,134,135,136,137,138,139,140,141,142,143,144,145,146,147,148,149,150,151,
    152,154,155,156,157,158,159,160,161,162,163,164,165,166,167,168,176,177,178,
    179,180,181,200,201,202,205,210,211,212,213,214,215,216,218,220,221,225,226];
  var HEVC_SUFFIX = [3,4,5,17,22,132,146,210,211,214,215,221,222,223,224];
  var VVC_PREFIX = [0,1,3,4,5,19,45,47,56,129,130,133,137,142,144,145,147,148,
    149,150,153,154,155,156,165,168,177,179,180,200,201,202,203,204,205,206,207,
    208,209,210,211,212,213,214,215,216,217,218,219,220,221,225,226,227];
  var VVC_SUFFIX = [3,4,5,132,133,210,211,214,215,217,221,222,223,224];
  var DISPATCH = {
    h264: { prefix: setOf(AVC_DISPATCH), suffix: setOf(AVC_DISPATCH) },
    h265: { prefix: setOf(HEVC_PREFIX), suffix: setOf(HEVC_SUFFIX) },
    h266: { prefix: setOf(VVC_PREFIX), suffix: setOf(VVC_SUFFIX) }
  };
  var CODEC_LABEL = { h264: 'H.264 Annex D', h265: 'H.265 Annex D', h266: 'H.266 Annex D / H.274' };

  function payloadName(codec, type) {
    var over = CODEC_NAMES[codec] && CODEC_NAMES[codec][type];
    if (over) return over;
    var e = PAYLOAD_TYPES[type];
    return e ? e[0] : ('reserved / unknown (' + type + ')');
  }
  function namesFor(codec) {
    var o = {};
    for (var k in PAYLOAD_TYPES) if (PAYLOAD_TYPES.hasOwnProperty(k)) o[k] = PAYLOAD_TYPES[k][0];
    var over = CODEC_NAMES[codec] || {};
    for (var t in over) if (over.hasOwnProperty(t)) o[t] = over[t];
    return o;
  }

  /* ------------------------------------------------------------------ */
  /* Bit cursor over a raw, already-unescaped RBSP payload.             */
  /* `map` optionally maps an RBSP byte index to its absolute file       */
  /* offset, so rows still point at the right byte after EPB removal.   */
  /* ------------------------------------------------------------------ */
  function offAt(map, base, idx) {
    return (map && map[idx] != null) ? map[idx] : base + idx;
  }
  function Cursor(data, start, size, base, map) {
    this.d = data;
    this.s = start;
    this.e = start + Math.min(Math.max(size || 0, 0), data.length - start);
    this.base = base || 0;
    this.map = map || null;
    this.p = 0;                         // bit offset inside the window
    this.rows = [];
    this.depth = 0;
  }
  Cursor.prototype.off = function (bitPos) {
    return offAt(this.map, this.base, this.s + (bitPos >> 3));
  };
  Cursor.prototype.bit = function () {
    var idx = this.s + (this.p >> 3);
    if (idx >= this.e) throw new Error('SEI payload overrun');
    var v = (this.d[idx] >> (7 - (this.p & 7))) & 1;
    this.p++;
    return v;
  };
  Cursor.prototype.push = function (name, syntax, bits, value, note, startBit) {
    this.rows.push({ name: name, syntax: syntax, bits: bits, value: value,
      note: note || '', offset: this.off(startBit), depth: this.depth });
  };
  Cursor.prototype.u = function (name, n, note) {
    var startBit = this.p, v = 0;
    for (var i = 0; i < n; i++) v = v * 2 + this.bit();   // no 32-bit sign overflow
    this.push(name, 'u(' + n + ')', n, v, note, startBit);
    return v;
  };
  Cursor.prototype.uv = function (name, n, note) {
    var startBit = this.p, v = 0;
    for (var i = 0; i < n; i++) v = v * 2 + this.bit();
    this.push(name, 'u(v) v=' + n, n, v, note, startBit);
    return v;
  };
  /** Signed i(n), two's complement (time_offset / rotation angles). */
  Cursor.prototype.i = function (name, n, note) {
    var v = this.u(name, n, note), lim = Math.pow(2, n);
    var sv = v >= lim / 2 ? v - lim : v;
    this.rows[this.rows.length - 1].syntax = 'i(' + n + ')';
    this.rows[this.rows.length - 1].value = sv;
    return sv;
  };
  Cursor.prototype.flag = function (name, note) {
    var startBit = this.p;
    var v = this.bit();
    this.push(name, 'u(1)', 1, v, note || (v ? 'true' : 'false'), startBit);
    return v;
  };
  Cursor.prototype.ue = function (name, note) {
    var zeros = 0, pos = this.p;
    while (this.bit() === 0) { zeros++; if (zeros > 32) throw new Error('ue() overrun'); }
    var v = 1;
    for (var i = 0; i < zeros; i++) v = v * 2 + this.bit();
    v -= 1;
    this.push(name, 'ue(v)', this.p - pos, v, note, pos);
    return v;
  };
  Cursor.prototype.se = function (name, note) {
    var pos = this.p, k = this.ue(name, note);
    var v = (k % 2) ? (k + 1) / 2 : -(k / 2);
    var row = this.rows[this.rows.length - 1];
    row.syntax = 'se(v)';
    row.value = v;
    row.offset = this.off(pos);
    return v;
  };
  /** Arbitrary byte string rendered as hex (hashes, UUIDs, reserved data). */
  Cursor.prototype.bytes = function (name, n, note) {
    if (n <= 0) return '';
    var pos = this.p, s = '';
    for (var i = 0; i < n; i++) {
      var v = 0;
      for (var b = 0; b < 8; b++) v = v * 2 + this.bit();
      s += (v < 16 ? '0' : '') + v.toString(16).toUpperCase();
    }
    this.push(name, 'b(' + n + '*8)', n * 8, s, note, pos);
    return s;
  };
  Cursor.prototype.note = function (text) {
    if (this.rows.length) this.rows[this.rows.length - 1].note = text;
    return text;
  };
  Cursor.prototype.group = function (name, note) {
    this.rows.push({ name: name, syntax: '', bits: '', value: '', note: note || '',
      offset: this.off(this.p), depth: this.depth, group: true });
  };
  Cursor.prototype.absByte = function () { return this.off(this.p); };
  Cursor.prototype.align = function (name) {
    var rem = (8 - (this.p & 7)) & 7;
    if (rem) {
      var startBit = this.p, v = 0;
      for (var i = 0; i < rem; i++) v = v * 2 + this.bit();
      this.push(name || 'alignment_zero_bits', 'u(' + rem + ')', rem, v,
        'byte alignment', startBit);
    }
  };
  Cursor.prototype.skip = function (n) {
    for (var i = 0; i < n; i++) this.bit();
  };
  Cursor.prototype.bitsLeft = function () { return (this.e - this.s) * 8 - this.p; };
  Cursor.prototype.bytePos = function () { return this.s + (this.p >> 3); };

  /* ------------------------------------------------------------ MDCV */
  /* 137 — SMPTE ST 2086 mastering_display_colour_volume (24 bytes).   */
  function decodeMDCV(data, start, size, base, map) {
    var hdr = {};
    var c = new Cursor(data, start, size, base, map);
    var prim = [];
    for (var i = 0; i < 3; i++) {
      var x = c.u('display_primaries_x[' + i + ']', 16);
      c.note(PRIMARIES_NAMES[i] + ' x = ' + fmt4(x / 50000) + ' CIE x');
      var y = c.u('display_primaries_y[' + i + ']', 16);
      c.note(PRIMARIES_NAMES[i] + ' y = ' + fmt4(y / 50000) + ' CIE y');
      prim.push([x / 50000, y / 50000]);
    }
    var wx = c.u('white_point_x', 16); c.note('D' + wx + ' — ' + fmt4(wx / 50000));
    var wy = c.u('white_point_y', 16); c.note(fmt4(wy / 50000));
    var maxL = c.u('max_display_mastering_luminance', 32);
    c.note(fmt4(maxL / 10000) + ' cd/m²');
    var minL = c.u('min_display_mastering_luminance', 32);
    c.note(fmt4(minL / 10000) + ' cd/m²');
    hdr.mastering = {
      primaries: prim, white: [wx / 50000, wy / 50000],
      maxLum: maxL / 10000, minLum: minL / 10000
    };
    return { rows: c.rows, hdr: hdr };
  }

  /* ------------------------------------------------------------ CLLI */
  /* 144 — content_light_level_info: MaxCLL + MaxFALL, u16 each.       */
  function decodeCLLI(data, start, size, base, map) {
    var c = new Cursor(data, start, size, base, map);
    var maxCLL = c.u('max_content_light_level', 16); c.note('MaxCLL ' + maxCLL + ' cd/m²');
    var maxFALL = c.u('max_pic_average_light_level', 16); c.note('MaxFALL ' + maxFALL + ' cd/m²');
    return { rows: c.rows, hdr: { maxCLL: maxCLL, maxFALL: maxFALL } };
  }

  /* SEI 147 — alternative_transfer_characteristics (1 byte).          */
  function decodeAltTransfer(data, start, size, base, map) {
    var c = new Cursor(data, start, size, base, map);
    var v = c.u('preferred_transfer_characteristics', 8);
    c.note(transferName(v));
    return { rows: c.rows, hdr: { altTransfer: { code: v, name: transferName(v) } } };
  }

  /* SEI 148 — ambient_viewing_environment (SMPTE ST 2086 §7).         */
  function decodeAmbient(data, start, size, base, map) {
    var c = new Cursor(data, start, size, base, map);
    var ill = c.u('ambient_illuminance', 32); c.note(fmt4(ill / 10000) + ' lux');
    var ax = c.u('ambient_light_x', 16); c.note(fmt4(ax / 50000) + ' CIE x');
    var ay = c.u('ambient_light_y', 16); c.note(fmt4(ay / 50000) + ' CIE y');
    return { rows: c.rows, hdr: { ambient: { illuminance: ill / 10000,
      x: ax / 50000, y: ay / 50000 } } };
  }

  /* SEI 149 — content_colour_volume (HEVC D.2.40 / H.274).            */
  function decodeCCV(data, start, size, base, map) {
    var hdr = { ccv: {} };
    var c = new Cursor(data, start, size, base, map);
    var cancel = c.flag('ccv_cancel_flag');
    if (!cancel) {
      c.flag('ccv_persistence_flag');
      var pp = c.flag('ccv_primaries_present_flag');
      var minP = c.flag('ccv_min_luminance_value_present_flag');
      var maxP = c.flag('ccv_max_luminance_value_present_flag');
      var avgP = c.flag('ccv_avg_luminance_value_present_flag');
      c.u('reserved_zero_2bits', 2);
      if (pp) {
        var prim = [];
        for (var i = 0; i < 3; i++) {
          var x = c.u('ccv_primaries_x[' + i + ']', 16); c.note(fmt4(x / 50000));
          var y = c.u('ccv_primaries_y[' + i + ']', 16); c.note(fmt4(y / 50000));
          prim.push([x / 50000, y / 50000]);
        }
        hdr.ccv.primaries = prim;
      }
      if (minP) {
        var minV = c.u('ccv_min_luminance_value', 32); c.note(fmt4(minV / 1e7) + ' cd/m²');
        hdr.ccv.minLum = minV / 1e7;
      }
      if (maxP) {
        var maxV = c.u('ccv_max_luminance_value', 32); c.note(fmt4(maxV / 1e4) + ' cd/m²');
        hdr.ccv.maxLum = maxV / 1e4;
      }
      if (avgP) {
        var avgV = c.u('ccv_avg_luminance_value', 32); c.note(fmt4(avgV / 1e7) + ' cd/m²');
        hdr.ccv.avgLum = avgV / 1e7;
      }
    }
    return { rows: c.rows, hdr: hdr };
  }

  /* Printable preview of the bytes a decoder chose not to interpret.  */
  function dumpRest(data, start, pos, end, base, name, map) {
    var rows = [];
    if (pos < end) {
      var text = '';
      for (var j = pos; j < Math.min(end, pos + 32); j++) {
        var ch = data[j];
        text += (ch >= 32 && ch < 127) ? String.fromCharCode(ch) : '.';
      }
      rows.push({ name: name || 'itu_t_t35_payload_byte[]', syntax: '',
        bits: (end - pos) * 8, value: text,
        note: (end - pos) + ' bytes (first 32 shown)',
        offset: offAt(map, base || 0, pos), depth: 0 });
    }
    return rows;
  }

  /* ------------------------------------------------------- ST 2094-40 */
  /* SMPTE ST 2094 Application 4 — HDR10+ dynamic metadata. The cursor  */
  /* starts at application_version; the T.35 identification was read by */
  /* the caller. Field order follows ffmpeg dynamic_hdr10_plus.c.       */
  function decodeST2094_40(c) {
    var hdr = { hdr10plus: {} };
    var version = c.u('application_version', 8);
    hdr.hdr10plus.version = version;
    var nw = c.u('num_windows', 2);
    hdr.hdr10plus.windows = nw;
    if (nw < 1 || nw > 3) throw new Error('bad num_windows');
    for (var w = 1; w < nw; w++) {
      c.u('window_upper_left_corner_x[' + w + ']', 16);
      c.u('window_upper_left_corner_y[' + w + ']', 16);
      c.u('window_lower_right_corner_x[' + w + ']', 16);
      c.u('window_lower_right_corner_y[' + w + ']', 16);
      c.u('center_of_ellipse_x[' + w + ']', 16);
      c.u('center_of_ellipse_y[' + w + ']', 16);
      c.u('rotation_angle[' + w + ']', 8);
      c.u('semimajor_axis_internal_ellipse[' + w + ']', 16);
      c.u('semimajor_axis_external_ellipse[' + w + ']', 16);
      c.u('semiminor_axis_external_ellipse[' + w + ']', 16);
      c.flag('overlap_process_option[' + w + ']');
    }
    var targetLum = c.u('targeted_system_display_maximum_luminance', 27);
    c.note(targetLum + ' cd/m²');
    hdr.hdr10plus.targetLum = targetLum;
    var tsdFlag = c.flag('targeted_system_display_actual_peak_luminance_flag');
    if (tsdFlag) {
      var rowsN = c.u('num_rows_targeted_system_display_actual_peak_luminance', 5);
      var colsN = c.u('num_cols_targeted_system_display_actual_peak_luminance', 5);
      for (var rr = 0; rr < rowsN; rr++) {
        for (var cc = 0; cc < colsN; cc++) {
          var v = c.u('targeted_system_display_actual_peak_luminance[' + rr + '][' + cc + ']', 4);
          c.note(fmt4(v / 15));
        }
      }
    }
    var w0 = null;
    for (var wi = 0; wi < nw; wi++) {
      var maxscl = [];
      for (var k = 0; k < 3; k++) {
        var ms = c.u('maxscl[' + wi + '][' + k + ']', 17);
        c.note(fmt4(ms / 10) + ' cd/m²');
        maxscl.push(ms / 10);
      }
      var avg = c.u('average_maxrgb[' + wi + ']', 17);
      c.note(fmt4(avg / 10) + ' cd/m²');
      var nd = c.u('num_distribution_maxrgb_percentiles[' + wi + ']', 4);
      var dist = [];
      for (var di = 0; di < nd; di++) {
        var pct = c.u('distribution_maxrgb_percentage[' + wi + '][' + di + ']', 7);
        c.note(pct + '%');
        var pv = c.u('distribution_maxrgb_percentile[' + wi + '][' + di + ']', 17);
        c.note(fmt4(pv / 10) + ' cd/m²');
        dist.push([pct, pv / 10]);
      }
      var frac = c.u('fraction_bright_pixels[' + wi + ']', 10);
      c.note(fmt4(frac / 1000));
      if (wi === 0) w0 = { maxscl: maxscl, avg: avg / 10, dist: dist, frac: frac / 1000 };
    }
    hdr.hdr10plus.window0 = w0;
    var masterFlag = c.flag('mastering_display_actual_peak_luminance_flag');
    if (masterFlag) {
      var mrows = c.u('num_rows_mastering_display_actual_peak_luminance', 5);
      var mcols = c.u('num_cols_mastering_display_actual_peak_luminance', 5);
      for (var mr = 0; mr < mrows; mr++) {
        for (var mc = 0; mc < mcols; mc++) {
          var mv = c.u('mastering_display_actual_peak_luminance[' + mr + '][' + mc + ']', 4);
          c.note(fmt4(mv / 15));
        }
      }
    }
    var tone = 0;
    for (var tw = 0; tw < nw; tw++) {
      var tm = c.flag('tone_mapping_flag[' + tw + ']');
      if (tm) {
        tone = 1;
        var kx = c.u('knee_point_x[' + tw + ']', 12); c.note(fmt4(kx / 4095));
        var ky = c.u('knee_point_y[' + tw + ']', 12); c.note(fmt4(ky / 4095));
        var nb = c.u('num_bezier_curve_anchors[' + tw + ']', 4);
        var anchors = [];
        for (var a = 0; a < nb; a++) {
          var av = c.u('bezier_curve_anchor[' + tw + '][' + a + ']', 10);
          c.note(fmt4(av / 1023));
          anchors.push(av);
        }
        if (tw === 0) { hdr.hdr10plus.knee = [kx, ky]; hdr.hdr10plus.anchors = anchors; }
      }
      var csm = c.flag('color_saturation_mapping_flag[' + tw + ']');
      if (csm) { var cw = c.u('color_saturation_weight[' + tw + ']', 6); c.note(fmt4(cw / 8)); }
    }
    hdr.hdr10plus.profile = tone ? 'B' : 'A';
    c.align();
    return hdr;
  }

  /* ------------------------------------------------------- ST 2094-10 */
  /* Dolby SL-HDR1 inside a GA94 user_data_type_code 0x09 payload. The  */
  /* cursor starts at app_identifier (Exp-Golomb syntax).               */
  function decodeST2094_10(c) {
    var hdr = { slHdr1: { blocks: [] } };
    var appId = c.ue('app_identifier');
    if (appId !== 1) return hdr;
    var ver = c.ue('app_version');
    hdr.slHdr1.version = ver;
    var refresh = c.flag('metadata_refresh_flag');
    if (refresh) {
      var n = c.ue('num_ext_blocks');
      if (n > 0) {
        c.align();
        for (var i = 0; i < n && c.bitsLeft() > 8; i++) {
          var len = c.ue('ext_block_length[' + i + ']');
          c.note(len + ' bytes');
          var level = c.u('ext_block_level[' + i + ']', 8);
          c.note(SL_HDR1_BLOCK_NAMES[level] || ('level ' + level));
          hdr.slHdr1.blocks.push(level);
          var endBit = c.p + len * 8;
          if (level === 1) {
            c.u('min_PQ[' + i + ']', 12); c.u('max_PQ[' + i + ']', 12); c.u('avg_PQ[' + i + ']', 12);
          } else if (level === 2) {
            c.u('target_max_PQ[' + i + ']', 12);
            c.u('trim_slope[' + i + ']', 12);
            c.u('trim_offset[' + i + ']', 12);
            c.u('trim_power[' + i + ']', 12);
            c.u('trim_chroma_weight[' + i + ']', 12);
            c.u('trim_saturation_gain[' + i + ']', 12);
            c.u('ms_weight[' + i + ']', 3);
          } else if (level === 3) {
            c.u('min_PQ_offset[' + i + ']', 12);
            c.u('max_PQ_offset[' + i + ']', 12);
            c.u('avg_PQ_offset[' + i + ']', 12);
          } else if (level === 4) {
            c.u('TF_PQ_mean[' + i + ']', 12);
            c.u('TF_PQ_stdev[' + i + ']', 12);
          } else if (level === 5) {
            c.u('active_area_left_offset[' + i + ']', 13);
            c.u('active_area_right_offset[' + i + ']', 13);
            c.u('active_area_top_offset[' + i + ']', 13);
            c.u('active_area_bottom_offset[' + i + ']', 13);
          }
          while (c.p < endBit && c.p + 8 <= endBit) c.u('ext_block_reserved[' + i + ']', 8);
          if (c.p < endBit) { var tail = endBit - c.p; for (var t = 0; t < tail; t++) c.bit(); }
        }
      }
    }
    c.align();
    return hdr;
  }

  /* ETSI TS 103 433 SL-HDR (ST 2094-20 / ST 2094-30), provider 0x003A. */
  function decodeSLHDR(c) {
    var hdr = { slHdr: {} };
    var mode = c.u('sl_hdr_mode_value_minus1', 4);
    var major = c.u('sl_hdr_spec_major_version_idc', 4);
    var minor = c.u('sl_hdr_spec_minor_version_idc', 7);
    hdr.slHdr.mode = mode + 1;
    hdr.slHdr.specVersion = major + '.' + minor;
    var cancel = c.flag('sl_hdr_cancel_flag');
    if (!cancel) {
      c.flag('sl_hdr_persistence_flag');
      var coded = c.flag('coded_picture_info_present_flag');
      var target = c.flag('target_picture_info_present_flag');
      var src = c.flag('src_mdcv_info_present_flag');
      c.flag('sl_hdr_extension_present_flag');
      var pm = c.u('sl_hdr_payload_mode', 3);
      hdr.slHdr.payloadMode = pm;
      function picture(prefix) {
        c.u(prefix + '_picture_primaries', 8);
        c.u(prefix + '_picture_max_luminance', 16);
        c.u(prefix + '_picture_min_luminance', 16);
      }
      if (coded) picture('coded');
      if (target) picture('target');
      if (src) {
        for (var i = 0; i < 3; i++) {
          c.u('src_mdcv_primaries_x[' + i + ']', 16);
          c.u('src_mdcv_primaries_y[' + i + ']', 16);
        }
        c.u('src_mdcv_ref_white_x', 16);
        c.u('src_mdcv_ref_white_y', 16);
        c.u('src_mdcv_max_mastering_luminance', 16);
        c.u('src_mdcv_min_mastering_luminance', 16);
      }
      for (var m = 0; m < 4; m++) c.u('matrix_coefficient_value[' + m + ']', 16);
      for (var q = 0; q < 2; q++) c.u('chroma_to_luma_injection[' + q + ']', 16);
      for (var k = 0; k < 3; k++) c.u('k_coefficient_value[' + k + ']', 8);
    }
    return hdr;
  }

  /* ------------------------------------------------------------ T.35 */
  /* SEI 4 — user_data_registered_itu_t_t35 (H.264 D.1.6 / H.265 D.2.6). */
  /* The standard syntax is only country_code + payload bytes; the        */
  /* provider-oriented identification below follows ATSC A/53, SMPTE     */
  /* ST 2094-40, ETSI TS 103 433 and GY/T 315.                           */
  function decodeT35(data, start, size, base, map) {
    var rows = [], hdr = {}, info = {};
    var p = start, end = start + size;
    function row(name, syntax, bits, value, note, idx) {
      rows.push({ name: name, syntax: syntax, bits: bits, value: value,
        note: note || '', offset: offAt(map, base || 0, idx), depth: 0 });
    }
    if (p >= end) return { rows: rows, hdr: hdr, info: info };
    var country = data[p];
    var countryName = country === 0xb5 ? 'United States'
      : country === 0x26 ? 'China' : country === 0xff ? 'extended' : '';
    row('itu_t_t35_country_code', 'b(8)', 8, country, countryName, p); p++;
    if (country === 0xff && p < end) {
      row('itu_t_t35_country_code_extended_byte', 'b(8)', 8, data[p], '', p); p++;
    }
    function rd16() { var v = ((data[p] || 0) << 8) | (data[p + 1] || 0); p += 2; return v; }
    function rd8() { return data[p++]; }
    function rd4() {
      var s = '';
      for (var i = 0; i < 4; i++) s += String.fromCharCode(data[p++] || 0);
      return s;
    }
    try {
      if (country === 0xb5 && p + 2 <= end) {
        var provider = rd16();
        row('itu_t_t35_terminal_provider_code', 'u(16)', 16, provider,
          ({ 0x0031: 'Dolby (GA94/DTG1)', 0x003a: 'Philips/Technicolor (SL-HDR)',
             0x003c: 'Samsung (HDR10+)' })[provider] || '', p - 2);
        if (provider === 0x0031 && p + 5 <= end) {
          var idOff = p, ident = rd4();
          row('terminal_provider_oriented_code', 'u(32)', 32, ident,
            ident === 'GA94' ? 'Dolby GA94 identifier'
            : ident === 'DTG1' ? 'DTV Active Format Description' : '', idOff);
          if (ident === 'GA94' && p < end) {
            var udOff = p, udType = rd8();
            row('user_data_type_code', 'u(8)', 8, udType,
              udType === 0x09 ? 'SMPTE ST 2094-10 (SL-HDR1)'
              : udType === 0x03 ? 'ATSC A/53 DTVCC captions (CEA-608/708)' : '', udOff);
            if (udType === 0x09) {
              var c = new Cursor(data, p, end - p, base, map);
              hdr = decodeST2094_10(c);
              rows = rows.concat(c.rows);
              p = c.bytePos();
            } else if (udType === 0x03) {
              info.captions = 'CEA-608/708 (ATSC A/53 DTVCC)';
            }
          } else if (ident === 'DTG1' && p < end) {
            info.afd = true;
            row('active_format_description_byte', 'b(8)', 8, data[p],
              'DTV Active Format Description (AFD)', p);
            p++;
          }
        } else if (provider === 0x003a && p < end) {
          var pocA = rd8();
          row('itu_t_t35_terminal_provider_oriented_code', 'u(8)', 8, pocA,
            pocA === 0 ? 'SL-HDR (ETSI TS 103 433)'
            : pocA === 2 ? 'SL-HDR information' : '', p - 1);
          if (pocA === 0) {
            var ca = new Cursor(data, p, end - p, base, map);
            hdr = decodeSLHDR(ca);
            rows = rows.concat(ca.rows);
            p = ca.bytePos();
          } else if (pocA === 2) {
            var cb = new Cursor(data, p, end - p, base, map);
            var spec = cb.u('ts_103_433_spec_version', 4);
            if (spec === 0) cb.u('ts_103_433_payload_mode', 4);
            else if (spec === 1) cb.u('sl_hdr_mode_support', 3);
            rows = rows.concat(cb.rows);
            p = cb.bytePos();
          }
        } else if (provider === 0x003c && p + 2 <= end) {
          var poc = rd16();
          row('itu_t_t35_terminal_provider_oriented_code', 'u(16)', 16, poc,
            poc === 0x0001 || poc === 0x0003 ? 'HDR dynamic metadata' : '', p - 2);
          if ((poc === 0x0001 || poc === 0x0003) && p < end) {
            var appOff = p, app = rd8();
            row('application_identifier', 'u(8)', 8, app,
              app === 4 ? 'SMPTE ST 2094-40 (HDR10+)' : '', appOff);
            if (app === 4) {
              var cc = new Cursor(data, p, end - p, base, map);
              hdr = decodeST2094_40(cc);
              rows = rows.concat(cc.rows);
              p = cc.bytePos();
            }
          }
        }
      } else if (country === 0x26 && p + 2 <= end) {
        var cnProvider = rd16();
        row('itu_t_t35_terminal_provider_code', 'u(16)', 16, cnProvider,
          cnProvider === 0x0004 ? 'HDR Vivid (GY/T 315)' : '', p - 2);
        if (cnProvider === 0x0004 && p + 2 <= end) {
          var cnPoc = rd16();
          row('itu_t_t35_terminal_provider_oriented_code', 'u(16)', 16, cnPoc,
            cnPoc === 0x0005 ? 'HDR Vivid version 1' : '', p - 2);
          if (cnPoc === 0x0005) hdr.hdrVivid = true;
        }
      }
    } catch (e) { /* malformed dynamic metadata — keep identification rows */ }
    rows = rows.concat(dumpRest(data, start, p, end, base, 'itu_t_t35_payload_byte[]', map));
    return { rows: rows, hdr: hdr, info: info };
  }

  /* ------------------------------------------------------------------ */
  /* Codec-independent payload decoders ('common:<type>').               */
  /* Each returns {rows?, info?, tables?}; rows default to c.rows.        */
  /* ------------------------------------------------------------------ */
  var UUID_NAMES = {
    'DC45E9BDE6D948B7962CD820D923EEEF': 'x264 / libavcodec encoder settings',
    '2CA2DE09B51747DBBB55A4FE7FC2FC4E': 'x265 encoder settings',
    '17EE8C60F84D11D98CD60800AA00B9D7': 'SMPTE ST 2094 / Dolby Vision related',
    'A6D99F3E0B8F4A2CBB3F47DAED7A75C': 'vendor private user data'
  };
  function parseEncoderText(text, codec) {
    var optAt = text.indexOf('options:');
    var head = optAt >= 0 ? text.slice(0, optAt) : text;
    var settings = optAt >= 0 ? text.slice(optAt + 8).trim().replace(/\s+/g, ' / ') : '';
    var parts = head.split(' - '), lib = [];
    for (var i = 0; i < parts.length; i++) {
      if (codec === 'h264' && lib.length >= 2) break;
      var seg = parts[i].trim();
      if (!seg) continue;
      if (/codec|copyright|copyleft|https?:|www\./i.test(seg)) continue;
      lib.push(seg.replace(/\s*\(build [^)]*\)/i, ''));
    }
    if (!lib.length) return null;
    return { library: lib.join(' - '), settings: settings };
  }

  var DECODERS = {};

  /* Adapter for the legacy HDR decoders (they take raw data/start/size). */
  function hdrDecoder(fn, extra) {
    return function (c, ctx) {
      var r = fn(ctx.rbsp, ctx.start, ctx.size, ctx.base, ctx.map);
      var info = { hdr: r.hdr };
      if (extra) extra(info, r.hdr);
      return { rows: r.rows, info: info };
    };
  }
  DECODERS['common:137'] = hdrDecoder(decodeMDCV, function (info, hdr) {
    if (hdr && hdr.mastering) {
      info.masteringLuminance = { max: hdr.mastering.maxLum, min: hdr.mastering.minLum };
    }
  });
  DECODERS['common:144'] = hdrDecoder(decodeCLLI);
  DECODERS['common:147'] = hdrDecoder(decodeAltTransfer);
  DECODERS['common:148'] = hdrDecoder(decodeAmbient);
  DECODERS['common:149'] = hdrDecoder(decodeCCV);
  DECODERS['common:4'] = function (c, ctx) {
    var r = decodeT35(ctx.rbsp, ctx.start, ctx.size, ctx.base, ctx.map);
    var info = Object.assign({}, r.info);
    if (r.hdr && Object.keys(r.hdr).length) info.hdr = r.hdr;
    return { rows: r.rows, info: info };
  };

  /* 3 — filler_payload(): payloadSize bytes equal to 0xFF. */
  DECODERS['common:3'] = function (c) {
    var n = Math.floor(c.bitsLeft() / 8);
    for (var i = 0; i < Math.min(n, 32); i++) {
      var v = c.u('ff_byte[' + i + ']', 8);
      c.note(v === 0xff ? 'filler, equal to 0xFF' : 'not 0xFF — malformed filler');
    }
    if (n > 32) c.group('… ' + (n - 32) + ' more ff_byte (all 0xFF)', '');
    return { info: { fillerPayload: n } };
  };

  /* 5 — user_data_unregistered(): 16-byte UUID + arbitrary bytes. */
  DECODERS['common:5'] = function (c, ctx) {
    var uuid = c.bytes('uuid_iso_iec_11578', 16);
    c.note(UUID_NAMES[uuid] || 'unregistered user data identifier');
    var n = Math.floor(c.bitsLeft() / 8), text = '';
    for (var i = 0; i < n; i++) {
      var ch = c.d[c.bytePos() + i];
      text += (ch >= 32 && ch < 127) ? String.fromCharCode(ch) : (ch === 0 ? '' : '.');
    }
    c.bytes('user_data_payload_byte[]', n);
    c.note(text.slice(0, 200));
    var info = { userData: text, uuid: uuid };
    var enc = parseEncoderText(text, ctx.codec);
    if (enc) info.encoder = enc;
    return { info: info };
  };

  /* 132 — decoded_picture_hash() (H.274 / H.265 D.2.20). suffix SEI. */
  DECODERS['common:132'] = function (c, ctx) {
    var ht = c.u('hash_type', 8);
    c.note(HASH_TYPE[ht] || 'reserved');
    var bytes = ht === 0 ? 16 : ht === 1 ? 2 : 4;
    var comps = (ctx.chromaFormatIdc == null || ctx.chromaFormatIdc !== 0) ? 3 : 1;
    var n = Math.floor(c.bitsLeft() / 8);
    comps = Math.min(comps, Math.floor(n / bytes), 3);
    for (var i = 0; i < comps; i++) {
      c.bytes('picture_hash[' + i + ']', bytes);
      c.note(['luma (Y)', 'chroma (Cb)', 'chroma (Cr)'][i] || ('component ' + i));
    }
    return { info: { decodedPictureHash: { type: ht, components: comps } } };
  };

  /* 19 — film_grain_characteristics(), H.274 / H.265 D.2.13 version. */
  DECODERS['common:19'] = function (c) {
    var cancel = c.flag('film_grain_characteristics_cancel_flag');
    if (!cancel) {
      c.u('film_grain_model_id', 2);
      var sep = c.flag('separate_colour_description_present_flag');
      if (sep) {
        c.u('film_grain_bit_depth_luma_minus8', 3);
        c.u('film_grain_bit_depth_chroma_minus8', 3);
        c.flag('film_grain_full_range_flag');
        c.u('film_grain_colour_primaries', 8);
        c.u('film_grain_transfer_characteristics', 8);
        c.u('film_grain_matrix_coeffs', 8);
      }
      c.u('blending_mode_id', 2);
      c.u('log2_scale_factor', 4);
      var present = [];
      for (var k = 0; k < 3; k++) present[k] = c.flag('comp_model_present_flag[' + k + ']');
      for (var cc = 0; cc < 3; cc++) {
        if (!present[cc]) continue;
        var nInt = c.u('num_intensity_intervals_minus1[' + cc + ']', 8) + 1;
        var nVal = c.u('num_model_values_minus1[' + cc + ']', 3) + 1;
        if (nInt > 256 || nVal > 8 || c.bitsLeft() < (nInt * (16 + nVal * 8))) break;
        for (var i = 0; i < nInt; i++) {
          c.u('intensity_interval_lower_bound[' + cc + '][' + i + ']', 8);
          c.u('intensity_interval_upper_bound[' + cc + '][' + i + ']', 8);
          for (var j = 0; j < nVal; j++) c.se('comp_model_value[' + cc + '][' + i + '][' + j + ']');
        }
      }
      c.flag('film_grain_characteristics_persistence_flag');
    }
    return { info: { filmGrain: !cancel } };
  };

  /* 45 — frame_packing_arrangement(), H.274 / H.265 D.2.16 version. */
  DECODERS['common:45'] = function (c) {
    c.ue('frame_packing_arrangement_id');
    var cancel = c.flag('frame_packing_arrangement_cancel_flag');
    if (!cancel) {
      var fpt = c.u('frame_packing_arrangement_type', 7);
      c.note(FP_TYPE[fpt] || 'reserved');
      var q = c.flag('quincunx_sampling_flag');
      c.u('content_interpretation_type', 6);
      c.flag('spatial_flipping_flag');
      c.flag('frame0_flipped_flag');
      c.flag('field_views_flag');
      c.flag('current_frame_is_frame0_flag');
      c.flag('frame0_self_contained_flag');
      c.flag('frame1_self_contained_flag');
      if (!q && fpt !== 5) {
        c.u('frame0_grid_position_x', 4); c.u('frame0_grid_position_y', 4);
        c.u('frame1_grid_position_x', 4); c.u('frame1_grid_position_y', 4);
      }
      c.u('frame_packing_arrangement_reserved_byte', 8);
      c.flag('frame_packing_arrangement_persistence_flag');
    }
    c.flag('upsampled_aspect_ratio_flag');
    return { info: { framePacking: !cancel } };
  };

  /* 47 — display_orientation(), H.274 / H.265 D.2.17 version. */
  DECODERS['common:47'] = function (c) {
    var cancel = c.flag('display_orientation_cancel_flag');
    if (!cancel) {
      c.flag('hor_flip'); c.flag('ver_flip');
      var rot = c.u('anticlockwise_rotation', 16);
      c.note('rotate ' + (rot * 360 / 65536).toFixed(2) + '° anticlockwise');
      c.flag('display_orientation_persistence_flag');
    }
    return { info: {} };
  };

  /* 150 — equirectangular_projection (H.265 D.2.41.1). */
  DECODERS['common:150'] = function (c) {
    var cancel = c.flag('erp_cancel_flag');
    if (!cancel) {
      c.flag('erp_persistence_flag');
      var gb = c.flag('erp_guard_band_flag');
      c.u('erp_reserved_zero_2bits', 2);
      if (gb) {
        c.u('erp_guard_band_type', 3);
        c.u('erp_left_guard_band_width', 8);
        c.u('erp_right_guard_band_width', 8);
      }
    }
    return { info: { projection360: cancel ? null : 'equirectangular' } };
  };
  /* 151 — cubemap_projection. */
  DECODERS['common:151'] = function (c) {
    var cancel = c.flag('cmp_cancel_flag');
    if (!cancel) c.flag('cmp_persistence_flag');
    return { info: { projection360: cancel ? null : 'cubemap' } };
  };
  /* 154 — sphere_rotation. */
  DECODERS['common:154'] = function (c) {
    var cancel = c.flag('sphere_rotation_cancel_flag');
    if (!cancel) {
      c.flag('sphere_rotation_persistence_flag');
      c.u('sphere_rotation_reserved_zero_6bits', 6);
      c.i('yaw_rotation', 32); c.i('pitch_rotation', 32); c.i('roll_rotation', 32);
    }
    return { info: {} };
  };
  /* 155 — regionwise_packing (H.265 D.2.41.5). */
  DECODERS['common:155'] = function (c) {
    var cancel = c.flag('rwp_cancel_flag');
    if (!cancel) {
      c.flag('rwp_persistence_flag');
      c.flag('constituent_picture_matching_flag');
      c.u('rwp_reserved_zero_5bits', 5);
      var n = c.u('num_packed_regions', 8);
      c.u('proj_picture_width', 32); c.u('proj_picture_height', 32);
      c.u('packed_picture_width', 16); c.u('packed_picture_height', 16);
      for (var i = 0; i < Math.min(n, 16) && c.bitsLeft() > 120; i++) {
        c.u('rwp_reserved_zero_4bits[' + i + ']', 4);
        c.u('rwp_transform_type[' + i + ']', 3);
        var gb = c.flag('rwp_guard_band_flag[' + i + ']');
        c.u('proj_region_width[' + i + ']', 32); c.u('proj_region_height[' + i + ']', 32);
        c.u('proj_region_top[' + i + ']', 32); c.u('proj_region_left[' + i + ']', 32);
        c.u('packed_region_width[' + i + ']', 16); c.u('packed_region_height[' + i + ']', 16);
        c.u('packed_region_top[' + i + ']', 16); c.u('packed_region_left[' + i + ']', 16);
        if (gb) {
          c.u('rwp_left_guard_band_width[' + i + ']', 8);
          c.u('rwp_right_guard_band_width[' + i + ']', 8);
          c.u('rwp_top_guard_band_height[' + i + ']', 8);
          c.u('rwp_bottom_guard_band_height[' + i + ']', 8);
          c.flag('rwp_guard_band_not_used_for_pred_flag[' + i + ']');
          for (var j = 0; j < 4; j++) c.u('rwp_guard_band_type[' + i + '][' + j + ']', 3);
          c.u('rwp_guard_band_reserved_zero_3bits[' + i + ']', 3);
        }
      }
    }
    return { info: {} };
  };
  /* 156 — omni_viewport (H.265 D.2.41.6). */
  DECODERS['common:156'] = function (c) {
    c.u('omni_viewport_id', 10);
    var cancel = c.flag('omni_viewport_cancel_flag');
    if (!cancel) {
      c.flag('omni_viewport_persistence_flag');
      var n = c.u('omni_viewport_cnt_minus1', 4) + 1;
      for (var i = 0; i < Math.min(n, 16) && c.bitsLeft() >= 160; i++) {
        c.i('omni_viewport_azimuth_centre[' + i + ']', 32);
        c.i('omni_viewport_elevation_centre[' + i + ']', 32);
        c.i('omni_viewport_tilt_centre[' + i + ']', 32);
        c.u('omni_viewport_hor_range[' + i + ']', 32);
        c.u('omni_viewport_ver_range[' + i + ']', 32);
      }
    }
    return { info: {} };
  };

  /* 200 — sei_manifest() (H.265 D.2.45 / H.266 D.8.1). */
  DECODERS['common:200'] = function (c, ctx) {
    var n = Math.min(c.u('manifest_num_sei_msg_types', 16), 64);
    for (var i = 0; i < n && c.bitsLeft() >= 24; i++) {
      var t = c.u('manifest_sei_payload_type[' + i + ']', 16);
      c.note(payloadName(ctx.codec, t));
      var d = c.u('manifest_sei_description[' + i + ']', 8);
      c.note(MANIFEST_DESC[d] || 'reserved');
    }
    return { info: { seiManifest: n } };
  };
  /* 201 — sei_prefix_indication() (H.265 D.2.46 / H.266 D.9.1). */
  DECODERS['common:201'] = function (c, ctx) {
    var t = c.u('prefix_sei_payload_type', 16);
    c.note(payloadName(ctx.codec, t));
    var n = Math.min(c.u('num_sei_prefix_indications_minus1', 8) + 1, 32);
    for (var i = 0; i < n && c.bitsLeft() >= 16; i++) {
      var bits = Math.min(c.u('num_bits_in_prefix_indication_minus1[' + i + ']', 16) + 1, 4096);
      c.note(bits + ' prefix bits');
      for (var j = 0; j < bits && c.bitsLeft() > 0; j++) c.u('sei_prefix_data_bit[' + i + '][' + j + ']', 1);
      c.align('byte_alignment_bit_equal_to_one');
    }
    return { info: {} };
  };
  /* 205 — shutter_interval_info() (H.265 D.2.48). */
  DECODERS['common:205'] = function (c) {
    c.u('sii_time_scale', 32);
    var fixed = c.flag('fixed_shutter_interval_within_clvs_flag');
    if (fixed) c.u('sii_num_units_in_shutter_interval', 32);
    else {
      var n = c.u('sii_max_sub_layers_minus1', 3) + 1;
      for (var i = 0; i < n; i++) c.u('sub_layer_num_units_in_shutter_interval[' + i + ']', 32);
    }
    return { info: {} };
  };
  /* 142 — colour_remapping_info() (H.264 D.1.30 / H.265 D.2.33). */
  DECODERS['common:142'] = function (c) {
    c.ue('colour_remap_id');
    var cancel = c.flag('colour_remap_cancel_flag');
    if (!cancel) {
      c.flag('colour_remap_persistence_flag');
      c.flag('colour_remap_video_signal_info_present_flag');
      c.u('colour_remap_full_range_flag', 1);
      c.u('colour_remap_primaries', 8);
      c.u('colour_remap_transfer_function', 8);
      c.u('colour_remap_matrix_coefficients', 8);
      c.u('colour_remap_input_bit_depth', 8);
      c.u('colour_remap_output_bit_depth', 8);
      c.u('colour_remap_pre_lut_num_val_minus1', 8);
      if (c.bitsLeft() > 8) c.bytes('colour_remap_data[]', Math.floor(c.bitsLeft() / 8));
    }
    return { info: {} };
  };
  /* 202 — annotated_regions(): leading fields only. */
  DECODERS['common:202'] = function (c) {
    var cancel = c.flag('ar_cancel_flag');
    if (!cancel) {
      c.flag('ar_not_optimized_for_viewing_flag');
      c.flag('ar_true_motion_flag');
      c.flag('ar_occluded_object_flag');
      c.flag('ar_object_clipping_flag');
      c.flag('ar_partial_object_flag');
      c.flag('ar_object_count_present_flag');
      c.u('ar_reserved_zero_2bits', 2);
    }
    return { info: {} };
  };
  /* Empty / trivial messages. */
  function emptyDecoder(note) {
    return function (c) {
      if (c.bitsLeft() >= 8) c.group(note || 'empty payload', '');
      return { info: {} };
    };
  }
  DECODERS['common:145'] = emptyDecoder('dependent_rap_indication() — empty payload');
  DECODERS['common:206'] = emptyDecoder('extended_drap_indication() — empty payload');
  DECODERS['common:135'] = emptyDecoder('no_display() — empty payload');
  DECODERS['common:134'] = function (c) { c.flag('refreshed_region_flag'); return { info: {} }; };
  DECODERS['common:131'] = function (c) {
    c.u('temporal_sub_layer_zero_idx', 8); c.u('irap_pic_id', 8); return { info: {} };
  };

  /* ------------------------------------------------------------------ */
  /* Codec-specific decoders.                                            */
  /* ------------------------------------------------------------------ */

  /* Clock timestamp loop shared by AVC pic_timing (D.1.3) and HEVC
   * time_code (D.2.27); `framesBits` is 8 for AVC and 9 for HEVC. */
  function clockTimestamp(c, i, framesBits, timeOffsetLen, withType) {
    var flag = c.flag('clock_timestamp_flag[' + i + ']');
    if (!flag) return;
    if (withType) c.u('ct_type', 2);
    c.flag(withType ? 'nuit_field_based_flag' : 'units_field_based_flag[' + i + ']');
    c.u('counting_type' + (withType ? '' : '[' + i + ']'), 5);
    var full = c.flag('full_timestamp_flag' + (withType ? '' : '[' + i + ']'));
    c.flag('discontinuity_flag' + (withType ? '' : '[' + i + ']'));
    c.flag('cnt_dropped_flag' + (withType ? '' : '[' + i + ']'));
    c.u('n_frames' + (withType ? '' : '[' + i + ']'), framesBits);
    if (full) {
      c.u('seconds_value' + (withType ? '' : '[' + i + ']'), 6);
      c.u('minutes_value' + (withType ? '' : '[' + i + ']'), 6);
      c.u('hours_value' + (withType ? '' : '[' + i + ']'), 5);
    } else {
      var sf = c.flag('seconds_flag' + (withType ? '' : '[' + i + ']'));
      if (sf) {
        c.u('seconds_value' + (withType ? '' : '[' + i + ']'), 6);
        var mf = c.flag('minutes_flag' + (withType ? '' : '[' + i + ']'));
        if (mf) {
          c.u('minutes_value' + (withType ? '' : '[' + i + ']'), 6);
          var hf = c.flag('hours_flag' + (withType ? '' : '[' + i + ']'));
          if (hf) c.u('hours_value' + (withType ? '' : '[' + i + ']'), 5);
        }
      }
    }
    if (!withType) timeOffsetLen = c.u('time_offset_length[' + i + ']', 5);
    if (timeOffsetLen > 0) c.i('time_offset' + (withType ? '' : '_value[' + i + ']'), timeOffsetLen);
  }

  /* ==== H.264 ====================================================== */
  /* AVC D.1.2 buffering_period — needs the SPS VUI HRD parameters. */
  DECODERS['h264:0'] = function (c, ctx) {
    var sps = ctx.sps || {}, info = {};
    c.ue('seq_parameter_set_id');
    var initLen = (sps.initialCpbRemovalDelayLength || 0) + 1;
    var loops = [];
    if (sps.nalHrdBpPresentFlag) loops.push('initial_cpb_removal_delay[SchedSelIdx]');
    if (sps.vclHrdBpPresentFlag) loops.push('initial_cpb_removal_delay[SchedSelIdx]');
    if (!loops.length) {
      c.group('buffering_period() — HRD parameters not signalled in the SPS VUI',
        'u(v) widths unknown; remaining payload shown as bytes');
      c.bytes('buffering_period_data[]', Math.floor(c.bitsLeft() / 8));
      return { info: info };
    }
    var cpbCnt = Math.min(sps.cpbCnt || 1, 32);
    for (var l = 0; l < loops.length; l++) {
      for (var i = 0; i < cpbCnt && c.bitsLeft() >= initLen * 2; i++) {
        c.uv(loops[l], initLen);
        c.uv('initial_cpb_removal_delay_offset[SchedSelIdx]', initLen);
      }
    }
    return { info: info };
  };
  /* AVC D.1.3 pic_timing — cpb/dpb delays come *before* pic_struct. */
  DECODERS['h264:1'] = function (c, ctx) {
    var sps = ctx.sps || {};
    var info = { hasPicTiming: true };
    if (sps.cpbDpbDelaysPresentFlag) {
      c.uv('cpb_removal_delay', (sps.cpbRemovalDelayLength || 0) + 1);
      c.uv('dpb_output_delay', (sps.dpbOutputDelayLength || 0) + 1);
    }
    if (sps.picStructPresentFlag) {
      var ps = c.u('pic_struct', 4);
      c.note(PIC_STRUCT[ps] || 'reserved');
      info.picStruct = ps;
      var numClockTS = [0, 1, 1, 1, 2, 3, 3, 2, 2, 2, 1, 1][ps] || 0;
      for (var i = 0; i < numClockTS; i++) clockTimestamp(c, i, 8, sps.timeOffsetLength || 0, true);
    } else if (c.bitsLeft() >= 7 && !sps.cpbDpbDelaysPresentFlag) {
      // VUI HRD context unavailable: common encoders still write pic_struct.
      var ps2 = c.u('pic_struct', 4);
      c.note(PIC_STRUCT[ps2] || 'reserved');
      var st = c.u('source_scan_type', 2);
      c.note(SCAN_TYPE[st] || 'reserved');
      c.flag('duplicate_flag');
      info.picStruct = ps2;
    }
    return { info: info };
  };
  /* AVC D.1.4 pan_scan_rect. */
  DECODERS['h264:2'] = function (c) {
    c.ue('pan_scan_rect_id');
    var cancel = c.flag('pan_scan_rect_cancel_flag');
    if (!cancel) {
      var n = Math.min(c.ue('pan_scan_cnt_minus1') + 1, 32);
      for (var i = 0; i < n && c.bitsLeft() > 8; i++) {
        c.se('pan_scan_rect_left_offset[' + i + ']');
        c.se('pan_scan_rect_right_offset[' + i + ']');
        c.se('pan_scan_rect_top_offset[' + i + ']');
        c.se('pan_scan_rect_bottom_offset[' + i + ']');
      }
      c.ue('pan_scan_rect_repetition_period');
    }
    return { info: {} };
  };
  /* AVC D.1.8 recovery_point — recovery_frame_cnt (ue), unlike HEVC's se. */
  DECODERS['h264:6'] = function (c) {
    var cnt = c.ue('recovery_frame_cnt');
    c.flag('exact_match_flag'); c.flag('broken_link_flag');
    c.u('changing_slice_group_idc', 2);
    return { info: { recoveryFrameCnt: cnt } };
  };
  /* AVC D.1.11 scene_info (different from HEVC D.2.9). */
  DECODERS['h264:9'] = function (c) {
    var present = c.flag('scene_info_present_flag');
    if (present) {
      c.ue('scene_id'); c.ue('scene_transition_type');
      if (c.bitsLeft() > 8) c.ue('second_scene_id');
    }
    return { info: {} };
  };
  /* AVC D.1.21 film grain — repetition_period, not persistence_flag. */
  DECODERS['h264:19'] = function (c) {
    var cancel = c.flag('film_grain_characteristics_cancel_flag');
    if (!cancel) {
      c.u('film_grain_model_id', 2);
      if (c.flag('separate_colour_description_present_flag')) {
        c.u('film_grain_bit_depth_luma_minus8', 3);
        c.u('film_grain_bit_depth_chroma_minus8', 3);
        c.flag('film_grain_full_range_flag');
        c.u('film_grain_colour_primaries', 8);
        c.u('film_grain_transfer_characteristics', 8);
        c.u('film_grain_matrix_coefficients', 8);
      }
      c.u('blending_mode_id', 2); c.u('log2_scale_factor', 4);
      var pres = [];
      for (var k = 0; k < 3; k++) pres[k] = c.flag('comp_model_present_flag[' + k + ']');
      for (var cc = 0; cc < 3; cc++) {
        if (!pres[cc]) continue;
        var nInt = c.u('num_intensity_intervals_minus1[' + cc + ']', 8) + 1;
        var nVal = c.u('num_model_values_minus1[' + cc + ']', 3) + 1;
        for (var i = 0; i < Math.min(nInt, 64) && c.bitsLeft() > 16; i++) {
          c.u('intensity_interval_lower_bound[' + cc + '][' + i + ']', 8);
          c.u('intensity_interval_upper_bound[' + cc + '][' + i + ']', 8);
          for (var j = 0; j < nVal; j++) c.se('comp_model_value[' + cc + '][' + i + '][' + j + ']');
        }
      }
      c.ue('film_grain_characteristics_repetition_period');
    }
    return { info: { filmGrain: !cancel } };
  };
  /* AVC D.1.26 frame_packing_arrangement (repetition_period + ext flag). */
  DECODERS['h264:45'] = function (c) {
    c.ue('frame_packing_arrangement_id');
    var cancel = c.flag('frame_packing_arrangement_cancel_flag');
    if (!cancel) {
      var fpt = c.u('frame_packing_arrangement_type', 7);
      c.note(FP_TYPE[fpt] || 'reserved');
      var q = c.flag('quincunx_sampling_flag');
      c.u('content_interpretation_type', 6);
      c.flag('spatial_flipping_flag'); c.flag('frame0_flipped_flag');
      c.flag('field_views_flag'); c.flag('current_frame_is_frame0_flag');
      c.flag('frame0_self_contained_flag'); c.flag('frame1_self_contained_flag');
      if (!q && fpt !== 5) {
        c.u('frame0_grid_position_x', 4); c.u('frame0_grid_position_y', 4);
        c.u('frame1_grid_position_x', 4); c.u('frame1_grid_position_y', 4);
      }
      c.u('frame_packing_arrangement_reserved_byte', 8);
      c.ue('frame_packing_arrangement_repetition_period');
    }
    c.flag('frame_packing_arrangement_extension_flag');
    return { info: { framePacking: !cancel } };
  };
  /* AVC D.1.27 display_orientation. */
  DECODERS['h264:47'] = function (c) {
    var cancel = c.flag('display_orientation_cancel_flag');
    if (!cancel) {
      c.flag('hor_flip'); c.flag('ver_flip');
      var rot = c.u('anticlockwise_rotation', 16);
      c.note('rotate ' + (rot * 360 / 65536).toFixed(2) + '° anticlockwise');
      c.ue('display_orientation_repetition_period');
      c.flag('display_orientation_extension_flag');
    }
    return { info: {} };
  };

  /* ==== H.265 ====================================================== */
  /* HEVC D.2.2 buffering_period. */
  DECODERS['h265:0'] = function (c, ctx) {
    var sps = ctx.sps || {};
    c.ue('bp_seq_parameter_set_id');
    var irap = 0;
    if (!sps.subPicHrd) irap = c.flag('irap_cpb_params_present_flag');
    if (irap) {
      c.uv('cpb_delay_offset', (sps.auCpbRemovalDelayLength || 0) + 1);
      c.uv('dpb_delay_offset', (sps.dpbOutputDelayLength || 0) + 1);
    }
    c.flag('concatenation_flag');
    c.uv('au_cpb_removal_delay_delta_minus1', (sps.auCpbRemovalDelayLength || 0) + 1);
    var initLen = (sps.initialCpbRemovalDelayLength || 0) + 1;
    var cpbCnt = Math.min(sps.cpbCnt || 1, 32);
    var groups = [];
    if (sps.nalHrd) groups.push('nal_');
    if (sps.vclHrd) groups.push('vcl_');
    for (var g = 0; g < groups.length; g++) {
      for (var i = 0; i < cpbCnt && c.bitsLeft() >= initLen * 2; i++) {
        c.uv(groups[g] + 'initial_cpb_removal_delay[' + i + ']', initLen);
        c.uv(groups[g] + 'initial_cpb_removal_offset[' + i + ']', initLen);
        if (sps.subPicHrd || irap) {
          c.uv(groups[g] + 'initial_alt_cpb_removal_delay[' + i + ']', initLen);
          c.uv(groups[g] + 'initial_alt_cpb_removal_offset[' + i + ']', initLen);
        }
      }
    }
    return { info: {} };
  };
  /* HEVC D.2.3 pic_timing. */
  DECODERS['h265:1'] = function (c, ctx) {
    var sps = ctx.sps || {}, info = { hasPicTiming: true };
    if (sps.frameFieldInfoPresentFlag) {
      var ps = c.u('pic_struct', 4); c.note(PIC_STRUCT[ps] || 'reserved');
      var st = c.u('source_scan_type', 2); c.note(SCAN_TYPE[st] || 'reserved');
      c.flag('duplicate_flag');
      info.picStruct = ps;
    }
    if (sps.cpbDpbDelaysPresentFlag) {
      c.uv('au_cpb_removal_delay_minus1', (sps.auCpbRemovalDelayLength || 0) + 1);
      c.uv('pic_dpb_output_delay', (sps.dpbOutputDelayLength || 0) + 1);
      if (sps.subPicHrd) c.uv('pic_dpb_output_du_delay', (sps.dpbOutputDelayDuLength || 0) + 1);
      if (sps.subPicHrd && sps.subPicCpbParamsInPicTimingSeiFlag) {
        var n = Math.min(c.ue('num_decoding_units_minus1') + 1, 64);
        var common = c.flag('du_common_cpb_removal_delay_flag');
        if (common) c.uv('du_common_cpb_removal_delay_increment_minus1', (sps.duCpbRemovalDelayIncrementLength || 0) + 1);
        for (var i = 0; i < n && c.bitsLeft() > 8; i++) {
          c.ue('num_nalus_in_du_minus1[' + i + ']');
          if (!common && i < n - 1) c.uv('du_cpb_removal_delay_increment_minus1[' + i + ']', (sps.duCpbRemovalDelayIncrementLength || 0) + 1);
        }
      }
    } else if (c.bitsLeft() >= 8 && !sps.frameFieldInfoPresentFlag) {
      c.group('pic_timing() — HRD flags not signalled in the SPS VUI',
        'common encoders write pic_struct first when no HRD is active');
      var ps2 = c.u('pic_struct', 4); c.note(PIC_STRUCT[ps2] || 'reserved');
      c.u('source_scan_type', 2); c.flag('duplicate_flag');
      info.picStruct = ps2;
    }
    return { info: info };
  };
  /* HEVC D.2.4 pan_scan_rect. */
  DECODERS['h265:2'] = function (c) {
    c.ue('pan_scan_rect_id');
    if (!c.flag('pan_scan_rect_cancel_flag')) {
      var n = Math.min(c.ue('pan_scan_cnt_minus1') + 1, 32);
      for (var i = 0; i < n && c.bitsLeft() > 8; i++) {
        c.se('pan_scan_rect_left_offset[' + i + ']');
        c.se('pan_scan_rect_right_offset[' + i + ']');
        c.se('pan_scan_rect_top_offset[' + i + ']');
        c.se('pan_scan_rect_bottom_offset[' + i + ']');
      }
      c.flag('pan_scan_rect_persistence_flag');
    }
    return { info: {} };
  };
  /* HEVC D.2.8 recovery_point — recovery_poc_cnt is se(v). */
  DECODERS['h265:6'] = function (c) {
    var cnt = c.se('recovery_poc_cnt');
    c.flag('exact_match_flag'); c.flag('broken_link_flag');
    return { info: { recoveryPocCnt: cnt } };
  };
  DECODERS['h266:6'] = DECODERS['h265:6'];
  /* HEVC D.2.9 scene_info. */
  DECODERS['h265:9'] = function (c) {
    if (c.flag('scene_info_present_flag')) {
      c.flag('prev_scene_id_valid_flag');
      c.ue('scene_id');
      var tr = c.ue('scene_transition_type');
      if (tr > 3) c.ue('second_scene_id');
    }
    return { info: {} };
  };
  /* HEVC D.2.19 structure_of_pictures_info. */
  DECODERS['h265:128'] = function (c) {
    c.ue('sop_seq_parameter_set_id');
    var n = Math.min(c.ue('num_entries_in_sop_minus1') + 1, 64);
    for (var i = 0; i < n && c.bitsLeft() > 16; i++) {
      var nut = c.u('sop_vcl_nut[' + i + ']', 6);
      c.u('sop_temporal_id[' + i + ']', 3);
      if (nut !== 19 && nut !== 20) c.ue('sop_short_term_rps_idx[' + i + ']');
      if (i > 0) c.se('sop_poc_delta[' + i + ']');
    }
    return { info: {} };
  };
  /* HEVC D.2.21 active_parameter_sets (129 in HEVC, VSEI calls 129
   * parameter_sets_inclusion_indication — different syntax). */
  DECODERS['h265:129'] = function (c) {
    c.u('active_video_parameter_set_id', 4);
    c.flag('self_contained_cvs_flag');
    c.flag('no_parameter_set_update_flag');
    var n = Math.min(c.ue('num_sps_ids_minus1') + 1, 64);
    for (var i = 0; i < n && c.bitsLeft() > 8; i++) c.ue('active_seq_parameter_set_id[' + i + ']');
    c.group('layer_sps_idx[] — needs vps_base_layer_internal_flag / MaxLayersMinus1', '');
    return { info: {} };
  };
  DECODERS['h266:129'] = emptyDecoder('parameter_sets_inclusion_indication() — H.274 VSEI syntax');
  /* HEVC D.2.22 decoding_unit_info. */
  DECODERS['h265:130'] = function (c, ctx) {
    var sps = ctx.sps || {};
    c.ue('decoding_unit_idx');
    if (!sps.subPicCpbParamsInPicTimingSeiFlag) {
      c.uv('du_spt_cpb_removal_delay_increment', (sps.duCpbRemovalDelayIncrementLength || 0) + 1);
    }
    if (c.flag('dpb_output_du_delay_present_flag')) {
      c.uv('pic_spt_dpb_output_du_delay', (sps.dpbOutputDelayDuLength || 0) + 1);
    }
    return { info: {} };
  };
  /* HEVC D.2.24 scalable_nesting — nested sei_message() loop. */
  DECODERS['h265:133'] = function (c, ctx) {
    c.flag('bitstream_subset_flag');
    var op = c.flag('nesting_op_flag');
    if (op) {
      var def = c.flag('default_op_flag');
      var n = Math.min(c.ue('nesting_num_ops_minus1') + 1, 64);
      for (var i = def; i < n && c.bitsLeft() > 8; i++) {
        c.u('nesting_max_temporal_id_plus1[' + i + ']', 3);
        c.ue('nesting_op_idx[' + i + ']');
      }
    } else {
      var all = c.flag('all_layers_flag');
      if (!all) {
        c.u('nesting_no_op_max_temporal_id_plus1', 3);
        var nl = Math.min(c.ue('nesting_num_layers_minus1') + 1, 64);
        for (var j = 0; j < nl && c.bitsLeft() > 8; j++) c.u('nesting_layer_id[' + j + ']', 6);
      }
    }
    c.align('nesting_zero_bit');
    return { info: {}, nested: { start: c.bytePos(), end: c.e } };
  };
  /* HEVC D.2.27 time_code. */
  DECODERS['h265:136'] = function (c) {
    var n = c.u('num_clock_ts', 2);
    for (var i = 0; i < n && c.bitsLeft() > 8; i++) clockTimestamp(c, i, 9, 0, false);
    return { info: { timeCode: true } };
  };
  DECODERS['h265:146'] = function (c) { c.flag('coded_region_completion_flag'); return { info: {} }; };
  DECODERS['h265:143'] = function (c) { c.flag('field_pic_flag'); return { info: {} }; };

  /* ==== H.266 ====================================================== */
  /* VVC D.3.1 buffering_period is self-contained: the u(v) widths are
   * signalled inside the message, so no SPS/HRD state is needed. */
  DECODERS['h266:0'] = function (c) {
    var nal = c.flag('bp_nal_hrd_params_present_flag');
    var vcl = c.flag('bp_vcl_hrd_params_present_flag');
    var initLen = c.u('bp_cpb_initial_removal_delay_length_minus1', 5) + 1;
    var cpbLen = c.u('bp_cpb_removal_delay_length_minus1', 5) + 1;
    var dpbLen = c.u('bp_dpb_output_delay_length_minus1', 5) + 1;
    var du = c.flag('bp_du_hrd_params_present_flag');
    var duLen = 1, dpbDuLen = 1;
    if (du) {
      duLen = c.u('bp_du_cpb_removal_delay_increment_length_minus1', 5) + 1;
      dpbDuLen = c.u('bp_dpb_output_delay_du_length_minus1', 5) + 1;
      c.flag('bp_du_cpb_params_in_pic_timing_sei_flag');
      c.flag('bp_du_dpb_params_in_pic_timing_sei_flag');
    }
    c.flag('bp_concatenation_flag');
    if (c.flag('bp_additional_concatenation_info_present_flag')) {
      c.uv('bp_max_initial_removal_delay_for_concatenation', initLen);
    }
    c.uv('bp_cpb_removal_delay_delta_minus1', cpbLen);
    var maxSub = c.u('bp_max_sublayers_minus1', 3);
    var deltas = 0;
    if (maxSub > 0) deltas = c.flag('bp_cpb_removal_delay_deltas_present_flag');
    var nDeltas = 0;
    if (deltas) {
      nDeltas = Math.min(c.ue('bp_num_cpb_removal_delay_deltas_minus1') + 1, 32);
      for (var d = 0; d < nDeltas && c.bitsLeft() >= cpbLen; d++) {
        c.uv('bp_cpb_removal_delay_delta_val[' + d + ']', cpbLen);
      }
    }
    var cpbCnt = Math.min(c.ue('bp_cpb_cnt_minus1') + 1, 32);
    var subPresent = 0;
    if (maxSub > 0) subPresent = c.flag('bp_sublayer_initial_cpb_removal_delay_present_flag');
    for (var i = subPresent ? 0 : maxSub; i <= maxSub; i++) {
      var kinds = [];
      if (nal) kinds.push('bp_nal');
      if (vcl) kinds.push('bp_vcl');
      for (var k = 0; k < kinds.length; k++) {
        for (var j = 0; j < cpbCnt && c.bitsLeft() >= initLen * 2; j++) {
          c.uv(kinds[k] + '_initial_cpb_removal_delay[' + i + '][' + j + ']', initLen);
          c.uv(kinds[k] + '_initial_cpb_removal_offset[' + i + '][' + j + ']', initLen);
          if (du) {
            c.uv(kinds[k] + '_initial_alt_cpb_removal_delay[' + i + '][' + j + ']', duLen);
            c.uv(kinds[k] + '_initial_alt_cpb_removal_offset[' + i + '][' + j + ']', dpbDuLen);
          }
        }
      }
    }
    var offsets = 0;
    if (maxSub > 0) offsets = c.flag('bp_sublayer_dpb_output_offsets_present_flag');
    if (offsets) {
      for (var o = 0; o < maxSub && c.bitsLeft() > 8; o++) c.ue('bp_dpb_output_tid_offset[' + o + ']');
    }
    if (c.flag('bp_alt_cpb_params_present_flag')) c.flag('bp_use_alt_cpb_params_flag');
    return { info: { bufferingPeriod: { maxSublayers: maxSub + 1, cpbCnt: cpbCnt,
      cpbLen: cpbLen, dpbLen: dpbLen, duLen: duLen, dpbDuLen: dpbDuLen } } };
  };
  /* VVC D.4.1 pic_timing — needs the earlier BP SEI for u(v) widths. */
  DECODERS['h266:1'] = function (c, ctx) {
    var bp = (ctx.sps && ctx.sps.bufferingPeriod) || ctx.bufferingPeriod;
    var cpbLen = (bp && bp.cpbLen) || 1;
    var dpbLen = (bp && bp.dpbLen) || 1;
    c.uv('pt_cpb_removal_delay_minus1', cpbLen);
    if (!bp) c.group('pic_timing() — u(v) widths come from the applicable BP SEI', '');
    c.uv('pt_dpb_output_delay', dpbLen);
    return { info: { hasPicTiming: true } };
  };
  /* VVC D.5.1 decoding_unit_info. */
  DECODERS['h266:130'] = function (c, ctx) {
    var bp = ctx.bufferingPeriod || {};
    c.ue('dui_decoding_unit_idx');
    if (!bp.duCpbParamsInPicTimingSeiFlag) {
      var maxSub = bp.maxSublayers || 1;
      for (var i = (ctx.temporalId || 0); i < maxSub && c.bitsLeft() > 8; i++) {
        if (i < maxSub - 1 && !c.flag('dui_sublayer_delays_present_flag[' + i + ']')) continue;
        c.uv('dui_du_cpb_removal_delay_increment[' + i + ']', bp.duLen || 1);
      }
    }
    if (!bp.duDpbParamsInPicTimingSeiFlag) {
      if (c.flag('dui_dpb_output_du_delay_present_flag')) {
        c.uv('dui_dpb_output_du_delay', bp.dpbDuLen || 1);
      }
    }
    return { info: {} };
  };
  /* VVC D.6.1 scalable_nesting — official VVC conformance streams carry
   * most of their SEI messages nested inside SUFFIX_SEI / type 133. */
  DECODERS['h266:133'] = function (c, ctx) {
    var ols = c.flag('sn_ols_flag');
    var subpic = c.flag('sn_subpic_flag');
    if (ols) {
      var n = Math.min(c.ue('sn_num_olss_minus1') + 1, 64);
      for (var i = 0; i < n && c.bitsLeft() > 8; i++) c.ue('sn_ols_idx_delta_minus1[' + i + ']');
    } else {
      var all = c.flag('sn_all_layers_flag');
      if (!all) {
        var nl = Math.min(c.ue('sn_num_layers_minus1') + 1, 64);
        for (var j = 1; j < nl && c.bitsLeft() > 8; j++) c.u('sn_layer_id[' + j + ']', 6);
      }
    }
    if (subpic) {
      var ns = Math.min(c.ue('sn_num_subpics_minus1') + 1, 64);
      var len = Math.min(c.ue('sn_subpic_id_len_minus1') + 1, 16);
      for (var s = 0; s < ns && c.bitsLeft() >= len; s++) c.uv('sn_subpic_id[' + s + ']', len);
    }
    var seis = Math.min(c.ue('sn_num_seis_minus1') + 1, 64);
    c.align('sn_zero_bit');
    return { info: { scalableNesting: seis },
             nested: { start: c.bytePos(), end: c.e } };
  };
  /* VVC D.7.1 subpic_level_info. */
  DECODERS['h266:203'] = function (c) {
    var n = c.u('sli_num_ref_levels_minus1', 3) + 1;
    c.flag('sli_cbr_constraint_flag');
    var frac = c.flag('sli_explicit_fraction_present_flag');
    var nSub = 1;
    if (frac) nSub = Math.min(c.ue('sli_num_subpics_minus1') + 1, 32);
    var maxSub = c.u('sli_max_sublayers_minus1', 3);
    var infoPresent = c.flag('sli_sublayer_info_present_flag');
    c.align('sli_alignment_zero_bit');
    for (var k = infoPresent ? 0 : maxSub; k <= maxSub; k++) {
      for (var i = 0; i < n && c.bitsLeft() >= 16; i++) {
        c.u('sli_non_subpic_layers_fraction[' + i + '][' + k + ']', 8);
        c.u('sli_ref_level_idc[' + i + '][' + k + ']', 8);
        if (frac) {
          for (var j = 0; j < nSub && c.bitsLeft() >= 8; j++) {
            c.u('sli_ref_level_fraction_minus1[' + i + '][' + j + '][' + k + ']', 8);
          }
        }
      }
    }
    return { info: {} };
  };
  DECODERS['h266:207'] = emptyDecoder('constrained_rasl_encoding_indication() — empty payload');

  /* ------------------------------------------------------------------ */
  /* sei_rbsp() engine                                                   */
  /* ------------------------------------------------------------------ */
  function rbspOffsetMap(data, start, end, base) {
    var map = [], i = start;
    while (i < end) {
      if (i + 2 < end && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 3) {
        map.push(base + i - start, base + i + 1 - start);
        i += 3;
      } else { map.push(base + i - start); i++; }
    }
    return map;
  }

  /** Read a 0xFF-continued payloadType / payloadSize varint. */
  function readVarint(rbsp, p, to) {
    var v = 0, start = p;
    while (p < to && rbsp[p] === 0xff) { v += 255; p++; }
    if (p >= to) return null;
    v += rbsp[p++];
    return { value: v, next: p, bytes: p - start };
  }

  function isTrailingByte(rbsp, p, to, nested) {
    // sei_rbsp() ends with rbsp_trailing_bits(); SEI payloads are byte aligned,
    // so that is exactly one 0x80 byte (some muxers pad with 0x00).
    return !nested && (to - p === 1) && (rbsp[p] === 0x80 || rbsp[p] === 0x00);
  }

  function decodeMessage(ctx, type, start, size) {
    var c = new Cursor(ctx.rbsp, start, size, ctx.base, ctx.map);
    var msgCtx = Object.create(ctx);
    msgCtx.start = start; msgCtx.size = size; msgCtx.end = start + size;
    var fn = DECODERS[ctx.codec + ':' + type] || DECODERS['common:' + type];
    var allowed = (DISPATCH[ctx.codec] || DISPATCH.h264)[ctx.suffix ? 'suffix' : 'prefix'];
    if (!allowed[type]) {
      // sei_payload() falls through to reserved_sei_message() for values the
      // codec's Annex D does not dispatch for this prefix/suffix NAL type.
      // Skip by payloadSize; never a fatal error (H.266 §D.2.2).
      c.group('reserved_sei_message() — ' + CODEC_LABEL[ctx.codec] +
        ' does not dispatch payloadType ' + type +
        ' for ' + (ctx.suffix ? 'SUFFIX' : 'PREFIX') + ' SEI; skipped by payloadSize', '');
      c.bytes('reserved_sei_message_payload_byte[]', Math.floor(c.bitsLeft() / 8));
      return { rows: c.rows, info: {} };
    }
    if (!fn) {
      c.group(payloadName(ctx.codec, type) + '() — syntax in ' +
        (PAYLOAD_TYPES[type] && PAYLOAD_TYPES[type][1] === 'external' ? 'an external standard'
          : CODEC_LABEL[ctx.codec] + ' / H.274'), 'shown as raw bytes');
      c.bytes('sei_payload_byte[]', Math.floor(c.bitsLeft() / 8));
      return { rows: c.rows, info: {} };
    }
    try {
      var r = fn(c, msgCtx) || {};
      return { rows: r.rows || c.rows, info: r.info || {}, nested: r.nested || null };
    } catch (e) {
      // A malformed payload must not abort the remaining messages.
      return { rows: c.rows, info: {}, nested: null, error: String(e && e.message || e) };
    }
  }

  function walk(rbsp, from, to, ctx, nested) {
    var tables = [], p = from;
    while (p < to && ctx.guard++ < 512) {
      if (isTrailingByte(rbsp, p, to, nested)) {
        if (!nested) {
          tables.push({ title: 'rbsp_trailing_bits()', sub: 'end of sei_rbsp()', rows: [
            { name: 'rbsp_stop_one_bit', syntax: 'f(1)', bits: 1, value: rbsp[p] === 0x80 ? 1 : 0,
              note: '', offset: offAt(ctx.map, ctx.base, p), depth: 0 },
            { name: 'rbsp_alignment_zero_bits', syntax: 'f(7)', bits: 7, value: 0,
              note: '', offset: offAt(ctx.map, ctx.base, p), depth: 0 }
          ] });
        }
        break;
      }
      var typeStart = p;
      var t = readVarint(rbsp, p, to);
      if (!t) break;
      p = t.next;
      var sizeStart = p;
      var s = readVarint(rbsp, p, to);
      if (!s) break;
      p = s.next;
      var payloadStart = p, declared = s.value;
      var truncated = payloadStart + declared > to;
      var size = truncated ? Math.max(0, to - payloadStart) : declared;

      var name = payloadName(ctx.codec, t.value);
      var rows = [
        { name: 'payload_type', syntax: t.bytes > 1 ? 'u(8)*' : 'u(8)', bits: t.bytes * 8,
          value: t.value, note: name,
          offset: offAt(ctx.map, ctx.base, typeStart), depth: 0 },
        { name: 'payload_size', syntax: s.bytes > 1 ? 'u(8)*' : 'u(8)', bits: s.bytes * 8,
          value: s.value, note: (s.bytes > 1 ? '0xFF-continued; ' : '') +
            declared + ' RBSP bytes' + (truncated ? ' (truncated NAL)' : ''),
          offset: offAt(ctx.map, ctx.base, sizeStart), depth: 0 }
      ];

      var dec = decodeMessage(ctx, t.value, payloadStart, size);
      rows = rows.concat(dec.rows);
      var info = dec.info || {};
      var hdr = info.hdr;
      if (hdr) delete info.hdr;
      for (var key in info) if (info.hasOwnProperty(key)) ctx.info[key] = info[key];
      if (hdr) ctx.info.hdr = merge(ctx.info.hdr, hdr);
      if (dec.error) rows[1].note += ' — payload decode stopped: ' + dec.error;

      var idx = ctx.messages.length;
      var offset = offAt(ctx.map, ctx.base, payloadStart);
      ctx.messages.push({
        index: idx, codec: ctx.codec, payloadType: t.value, name: name,
        payloadSize: declared, nalSuffix: !!ctx.suffix, nested: !!nested,
        nalOffset: ctx.nalOffset, rbspOffset: offAt(ctx.map, ctx.base, typeStart),
        payloadOffset: offset
      });
      tables.push({ title: 'sei_message(' + idx + ')',
        sub: 'payloadType = ' + t.value + ' (' + name + '), ' + declared +
             ' bytes @ ' + (MA.hex ? MA.hex(offset, 8) : ('0x' + offset.toString(16))) +
             (nested ? ' — nested' : ''),
        rows: rows });
      // Nested sei_message() structures are walked only after their parent
      // section is emitted, so the message list follows bitstream order.
      if (dec.nested) tables = tables.concat(ctx.walkNested(dec.nested.start, dec.nested.end));
      p = payloadStart + size;
    }
    return tables;
  }

  /**
   * Parse an sei_rbsp() (NAL header + EPB already removed).
   * @param {Uint8Array} rbsp   unescaped RBSP bytes
   * @param {number} base       absolute file offset of rbsp[0]
   * @param {string} codec      'h264' | 'h265' | 'h266'
   * @param {object} [opts]     {suffix, sps, chromaFormatIdc, temporalId,
   *                            raw:{data,start,end}, offsets, nalOffset}
   */
  function parseSEI(rbsp, base, codec, opts) {
    opts = opts || {};
    codec = codec || 'h264';
    base = base || 0;
    rbsp = rbsp || new Uint8Array(0);
    var map = opts.offsets ||
      (opts.raw ? rbspOffsetMap(opts.raw.data, opts.raw.start, opts.raw.end, base) : null);
    var ctx = {
      codec: codec, base: base, map: map, rbsp: rbsp,
      suffix: !!opts.suffix, sps: opts.sps || null,
      chromaFormatIdc: opts.chromaFormatIdc, temporalId: opts.temporalId,
      nalOffset: opts.nalOffset, bufferingPeriod: null,
      tables: [], info: {}, messages: [], guard: 0, depth: 0
    };
    ctx.walkNested = function (start, end) {
      if (ctx.depth >= 4 || ctx.guard > 512) return [];
      ctx.depth++;
      var saved = ctx.suffix;
      var out = walk(rbsp, start, end, ctx, true);
      ctx.suffix = saved;
      ctx.depth--;
      return out;
    };
    ctx.tables = walk(rbsp, 0, rbsp.length, ctx, null);
    return { tables: ctx.tables, info: ctx.info, messages: ctx.messages };
  }

  /** Legacy HDR-only entry point, kept for callers and unit tests. */
  function decodePayload(type, data, start, size, base) {
    var empty = { rows: [], hdr: {} };
    if (!data || start + size > data.length) return empty;
    var fn = { 137: decodeMDCV, 144: decodeCLLI, 147: decodeAltTransfer,
               148: decodeAmbient, 149: decodeCCV, 4: decodeT35 }[type];
    if (!fn) return empty;
    try {
      var r = fn(data, start, size, base || 0, null);
      return { rows: r.rows, hdr: r.hdr || {} };
    } catch (e) { return empty; }
  }

  /** Merge per-message HDR summaries found across the NAL units of a track. */
  function merge(a, b) {
    a = a || {}; b = b || {};
    var out = {};
    ['mastering', 'maxCLL', 'maxFALL', 'altTransfer', 'ambient', 'ccv',
     'hdr10plus', 'slHdr1', 'slHdr', 'hdrVivid'].forEach(function (k) {
      if (a[k] !== undefined) out[k] = a[k];
      if (b[k] !== undefined) out[k] = b[k];      // later message wins
    });
    return out;
  }

  /**
   * Build the human-facing track summary. `colour` is the SPS VUI colour
   * description ({primaries, transfer, matrix}) when present.
   * @returns {{formats: string[], extras: {label,value}[]}}
   */
  function summarize(hdr, colour) {
    hdr = hdr || {};
    var formats = [], extras = [];
    var transfer = (hdr.altTransfer && hdr.altTransfer.name) ||
                   (colour && colour.transfer) || '';
    if (hdr.slHdr1 || hdr.slHdr) transfer = transfer || 'SMPTE ST 2084 (PQ)';

    if (hdr.hdr10plus) {
      formats.push('HDR10+ Profile ' + hdr.hdr10plus.profile + ' (SMPTE ST 2094-40)');
    }
    if (isPQ(transfer) && (hdr.mastering || hdr.maxCLL != null || hdr.hdr10plus)) {
      formats.push('HDR10 (SMPTE ST 2084/ST 2086)');
    } else if (isHLG(transfer)) {
      formats.push('HLG (ARIB STD-B67)');
    }
    if (hdr.slHdr1) formats.push('SL-HDR1 (SMPTE ST 2094-10)');
    if (hdr.slHdr) {
      formats.push('SL-HDR' + hdr.slHdr.mode + ' (ETSI TS 103 433, ST 2094-20/30)');
    }
    if (hdr.hdrVivid) formats.push('HDR Vivid (GY/T 315)');
    if (!formats.length && hdr.mastering) formats.push('SMPTE ST 2086 mastering metadata');
    if (!formats.length && hdr.ccv) formats.push('Content colour volume (SEI 149)');

    if (formats.length) extras.push({ label: 'HDR format', value: formats.join(', ') });
    if (isPQ(transfer) || isHLG(transfer)) {
      extras.push({ label: 'EOTF / transfer', value: transfer });
    } else if (hdr.altTransfer) {
      extras.push({ label: 'Alternative transfer', value: transfer });
    }
    if (hdr.maxCLL != null || hdr.maxFALL != null) {
      extras.push({ label: 'MaxCLL / MaxFALL',
        value: (hdr.maxCLL != null ? hdr.maxCLL : '—') + ' / ' +
               (hdr.maxFALL != null ? hdr.maxFALL : '—') + ' cd/m²' });
    }
    if (hdr.mastering) {
      var m = hdr.mastering;
      extras.push({ label: 'Mastering luminance',
        value: fmt4(m.minLum) + ' – ' + fmt4(m.maxLum) + ' cd/m²' });
      if (m.primaries && m.white) {
        var names = ['R', 'G', 'B'];
        var pv = m.primaries.map(function (q, i) {
          return names[i] + '(' + fmt4(q[0]) + ',' + fmt4(q[1]) + ')';
        });
        pv.push('D65(' + fmt4(m.white[0]) + ',' + fmt4(m.white[1]) + ')');
        extras.push({ label: 'Mastering primaries', value: pv.join(' ') });
      }
    }
    if (hdr.ambient) {
      extras.push({ label: 'Ambient environment',
        value: fmt4(hdr.ambient.illuminance) + ' lux, (' +
               fmt4(hdr.ambient.x) + ',' + fmt4(hdr.ambient.y) + ')' });
    }
    if (hdr.hdr10plus) {
      var hp = hdr.hdr10plus;
      var val = 'target display ' + hp.targetLum + ' cd/m², ' + hp.windows + ' window(s)';
      if (hp.anchors) val += ', ' + hp.anchors.length + ' tone-mapping anchors';
      extras.push({ label: 'HDR10+ metadata', value: val });
    }
    if (hdr.slHdr1) {
      extras.push({ label: 'SL-HDR1',
        value: 'v' + hdr.slHdr1.version + ', blocks: ' +
               (hdr.slHdr1.blocks.map(function (l) { return SL_HDR1_BLOCK_NAMES[l] || ('L' + l); }).join('; ') || 'none') });
    }
    if (hdr.slHdr) {
      extras.push({ label: 'SL-HDR',
        value: 'SL-HDR' + hdr.slHdr.mode + ' spec ' + hdr.slHdr.specVersion +
               ', payload mode ' + hdr.slHdr.payloadMode });
    }
    return { formats: formats, extras: extras };
  }

  MA.hdrSEI = {
    parseSEI: parseSEI,
    decodeMessage: decodeMessage,
    decodePayload: decodePayload,
    merge: merge,
    summarize: summarize,
    transferName: transferName,
    payloadName: payloadName,
    namesFor: namesFor,
    rbspOffsetMap: rbspOffsetMap,
    PAYLOAD_TYPES: PAYLOAD_TYPES,
    DISPATCH: DISPATCH,
    TRANSFER_CHARACTERISTICS: TRANSFER
  };
  MA.sei = MA.hdrSEI;
  if (global.MA === undefined) global.MA = MA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
