/* ============================================================================
 * MediaAnalyzer — codecs/h266.js
 *
 * H.266 / VVC syntax parsing (ITU-T Rec. H.266 | ISO/IEC 23090-3).
 *
 * VVC differs from HEVC in ways that break naive reuse of the H.265 reader:
 *   - the NAL header is 16 bits, not 8: forbidden(1) nuh_reserved_zero_bit(1)
 *     nal_unit_type(5) nuh_layer_id(6) nuh_temporal_id_plus1(3);
 *   - the SPS is signalled through a picture header, and parameter sets use a
 *     PTL with general_constraints_info() rather than the HEVC flag soup;
 *   - nal_unit_type 7-11 are the IRAP range (HEVC used 16-23).
 *
 * The VVC SPS runs to roughly 200 syntax elements; everything through the
 * coding-tool flags and the VUI is decoded here. Where a branch needs
 * information this build does not track, the field is recorded as present
 * without guessing its value — an honest gap beats a plausible wrong number.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var SR = MA.SyntaxReader, syn = MA.synSection;

  /* H.266 Table 5 — nal_unit_type */
  var NAL_TYPES = {
    0: 'TRAIL', 1: 'STSA', 2: 'RADL', 3: 'RASL', 4: 'IDR_W_RADL (reserved)',
    5: 'Reserved (VCL)', 6: 'Reserved (VCL)', 7: 'IDR_W_RADL', 8: 'IDR_N_LP',
    9: 'CRA', 10: 'GDR', 11: 'Reserved (IRAP)', 12: 'OPI',
    13: 'DCI', 14: 'VPS', 15: 'SPS', 16: 'PPS', 17: 'PREFIX_APS',
    18: 'SUFFIX_APS', 19: 'PH', 20: 'AUD', 21: 'EOS', 22: 'EOB',
    23: 'PREFIX_SEI', 24: 'SUFFIX_SEI', 25: 'FD'
  };
  function nalTypeName(t) {
    if (NAL_TYPES[t] != null) return NAL_TYPES[t];
    return t <= 11 ? 'Reserved (VCL)' : 'Reserved (non-VCL)';
  }

  var IRAP_TYPES = [7, 8, 9, 10, 11];

  var PROFILES = {
    1: 'Main 10', 2: 'Main 4:4:4 10', 3: 'Main 4:4:4 12', 4: 'Multilayer Main 10',
    5: 'Multilayer Main 10 4:4:4', 9: 'Main 10 Still Picture',
    10: 'Main 4:4:4 10 Still Picture', 11: 'Main 4:4:4 12 Still Picture',
    33: 'Main 10 4:4:4',
    65: 'Main 12', 66: 'Main 12 Intra', 67: 'Main 12 Still Picture',
    68: 'Multilayer Main 12', 69: 'Main 12 4:4:4', 70: 'Main 12 4:4:4 Intra',
    71: 'Main 12 4:4:4 Still Picture'
  };
  var CHROMA_FORMAT = ['monochrome', '4:2:0', '4:2:2', '4:4:4'];

  /* H.273 sample aspect ratio codes (vui_aspect_ratio_idc). */
  var ASPECT_RATIO = {
    1: '1:1 (square)', 2: '12:11', 3: '10:11', 4: '16:11', 5: '40:33',
    6: '24:11', 7: '20:11', 8: '32:11', 9: '80:33', 10: '18:11',
    11: '15:11', 12: '64:33', 13: '160:99', 14: '4:3', 15: '3:2', 16: '2:1'
  };
  var COLOUR_PRIMARIES = {
    1: 'BT.709', 4: 'BT.470 System M', 5: 'BT.470 System B/G', 6: 'SMPTE 170M',
    7: 'SMPTE 240M', 8: 'Generic film', 9: 'BT.2020', 10: 'XYZ',
    11: 'SMPTE RP 431-2 (DCI-P3)', 12: 'SMPTE EG 432-1 (Display P3)'
  };
  var TRANSFER_CHARACTERISTICS = {
    1: 'BT.709', 4: 'BT.470 System M', 5: 'BT.470 System B/G', 6: 'SMPTE 170M',
    7: 'SMPTE 240M', 8: 'Linear', 9: 'Logarithmic (100:1)',
    10: 'Logarithmic (316.227:1)', 11: 'IEC 61966-2-4', 12: 'BT.1361',
    13: 'IEC 61966-2-1 (sRGB)', 14: 'BT.2020 (10-bit)', 15: 'BT.2020 (12-bit)',
    16: 'SMPTE ST 2084 (PQ)', 17: 'SMPTE ST 428-1', 18: 'ARIB STD-B67 (HLG)'
  };
  var MATRIX_COEFFICIENTS = {
    0: 'Identity (RGB)', 1: 'BT.709', 4: 'FCC (US 73)', 5: 'BT.470 System B/G',
    6: 'SMPTE 170M', 7: 'SMPTE 240M', 8: 'YCgCo', 9: 'BT.2020 non-constant',
    10: 'BT.2020 constant', 11: 'SMPTE ST 2085', 12: 'Chroma-derived non-constant',
    13: 'Chroma-derived constant', 14: 'ICtCp'
  };

  var SEI_TYPES = {
    0: 'buffering_period', 1: 'pic_timing', 2: 'pan_scan_rect', 3: 'filler_payload',
    4: 'user_data_registered_itu_t_t35', 5: 'user_data_unregistered', 6: 'recovery_point',
    17: 'picture_information', 19: 'film_grain_characteristics',
    45: 'frame_packing_arrangement', 47: 'display_orientation',
    129: 'active_parameter_sets', 130: 'decoding_unit_info',
    132: 'decoded_picture_hash', 133: 'scalable_nesting',
    137: 'mastering_display_colour_volume', 138: 'dependent_parameter_sets',
    144: 'content_light_level_info', 145: 'dependent_parameter_sets',
    147: 'alternative_transfer_characteristics', 148: 'ambient_viewing_environment',
    149: 'content_colour_volume', 150: 'equirectangular_projection',
    151: 'cubemap_projection', 152: 'sphere_rotation', 153: 'regionwise_packing',
    154: 'omni_viewport', 155: 'generalized_cubemap_projection',
    156: 'subpicture_level_info', 157: 'alpha_channel_info',
    158: 'display_orientation', 160: 'layers_not_present',
    161: 'inter_layer_constraint', 162: 'alpha_channel_info'
  };

  /* ====================================================================== */

  /** profile_tier_level( profileTierPresentFlag, maxNumSubLayersMinus1 ) */
  function parsePTL(r, info, prefix, maxSubLayersMinus1, profileTierPresentFlag) {
    prefix = prefix || 'general_';
    if (maxSubLayersMinus1 == null) maxSubLayersMinus1 = 0;
    if (profileTierPresentFlag == null) profileTierPresentFlag = true;
    r.depth++;
    r.group('profile_tier_level( profileTierPresentFlag = ' + (profileTierPresentFlag ? 1 : 0) +
            ', MaxNumSubLayersMinus1 = ' + maxSubLayersMinus1 + ' )');
    var profileIdc = 0, tier = 0;
    if (profileTierPresentFlag) {
      r.cond('profileTierPresentFlag');
      profileIdc = r.u(prefix + 'profile_idc', 7);
      info.profileIdc = profileIdc;
      info.profile = PROFILES[profileIdc] || ('profile ' + profileIdc);
      r.note(info.profile);
      tier = r.flag(prefix + 'tier_flag');
      info.tier = tier;
      info.generalTierFlag = tier;
      r.note(tier ? 'High tier' : 'Main tier');
      r.endBlock();
    }
    var levelIdc = r.u(prefix + 'level_idc', 8);
    info.levelIdc = levelIdc;
    info.level = levelIdc ? (levelIdc / 30).toFixed(1) : '0.0';
    r.note('Level ' + info.level + ' (level_idc ' + levelIdc + ')');
    r.flag('ptl_frame_only_constraint_flag');
    r.flag('ptl_multilayer_enabled_flag');
    if (profileTierPresentFlag) {
      r.cond('profileTierPresentFlag');
      parseConstraintsInfo(r, info);
      r.endBlock();
    }

    var subPresent = [];
    if (maxSubLayersMinus1 > 0) {
      r.cond('sps_max_sublayers_minus1 > 0');
      for (var i = maxSubLayersMinus1 - 1; i >= 0; i--) {
        subPresent[i] = r.flag('ptl_sublayer_level_present_flag[' + i + ']');
      }
      r.endBlock();
    }
    while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0) r.flag('ptl_reserved_zero_bit');
    if (maxSubLayersMinus1 > 0) {
      for (i = maxSubLayersMinus1 - 1; i >= 0; i--) {
        if (subPresent[i]) r.u('sublayer_level_idc[' + i + ']', 8);
      }
    }
    var numSubProfiles = 0;
    if (profileTierPresentFlag) {
      r.cond('profileTierPresentFlag');
      numSubProfiles = r.u('ptl_num_sub_profiles', 8);
      for (i = 0; i < numSubProfiles && i < 32; i++) {
        r.u('general_sub_profile_idc[' + i + ']', 32);
      }
      r.endBlock();
    }
    r.depth--;
    return profileIdc;
  }

  /**
   * general_constraints_info(): the gci_present_flag gates a long list of
   * tool constraints; when absent the encoder writes five alignment zeros.
   */
  function parseConstraintsInfo(r, info) {
    var out = {};
    r.depth++;
    r.group('general_constraints_info()');
    var present = r.flag('gci_present_flag');
    if (present) {
      r.cond('gci_present_flag');
      out.intraOnly = r.flag('gci_intra_only_constraint_flag');
      out.allLayersIndependent = r.flag('gci_all_layers_independent_constraint_flag');
      r.flag('gci_one_au_only_constraint_flag');
      r.u('gci_sixteen_minus_max_bitdepth_constraint_idc', 4);
      r.u('gci_three_minus_max_chroma_format_constraint_idc', 2);
      r.flag('gci_no_mixed_nalu_types_in_pic_constraint_flag');
      r.flag('gci_no_trail_constraint_flag');
      r.flag('gci_no_stsa_constraint_flag');
      r.flag('gci_no_rasl_constraint_flag');
      r.flag('gci_no_radl_constraint_flag');
      r.flag('gci_no_idr_constraint_flag');
      r.flag('gci_no_cra_constraint_flag');
      r.flag('gci_no_gdr_constraint_flag');
      r.flag('gci_no_aps_constraint_flag');
      r.flag('gci_no_idr_rpl_constraint_flag');
      r.flag('gci_one_tile_per_pic_constraint_flag');
      r.flag('gci_pic_header_in_slice_header_constraint_flag');
      r.flag('gci_one_slice_per_pic_constraint_flag');
      r.flag('gci_no_rectangular_slice_constraint_flag');
      r.flag('gci_one_slice_per_subpic_constraint_flag');
      r.flag('gci_no_subpic_info_constraint_flag');
      r.u('gci_three_minus_max_log2_ctu_size_constraint_idc', 2);
      /* H.266 Table 7.3.3.2 — exact tool order after the CTU constraint idc. */
      var toolFlags = [
        'partition_constraints_override', 'mtt', 'qtbtt_dual_tree_intra',
        'palette', 'ibc', 'isp', 'mrl', 'mip', 'cclm',
        'ref_pic_resampling', 'res_change_in_clvs',
        'weighted_prediction', 'ref_wraparound', 'temporal_mvp', 'sbtmvp',
        'amvr', 'bdof', 'smvd', 'dmvr', 'mmvd', 'affine_motion', 'prof',
        'bcw', 'ciip', 'gpm',
        'luma_transform_size_64', 'transform_skip', 'bdpcm', 'mts', 'lfnst',
        'joint_cbcr', 'sbt', 'act', 'explicit_scaling_list', 'dep_quant',
        'sign_data_hiding', 'cu_qp_delta', 'chroma_qp_offset',
        'sao', 'alf', 'ccalf', 'lmcs', 'ladf', 'virtual_boundaries'
      ];
      for (var ti = 0; ti < toolFlags.length; ti++) {
        r.flag('gci_no_' + toolFlags[ti] + '_constraint_flag');
      }
      var additionalBits = r.u('gci_num_additional_bits', 8);
      var usedAdditional = 0;
      if (additionalBits > 5) {
        r.cond('gci_num_additional_bits > 5');
        r.flag('gci_all_rap_pictures_constraint_flag');
        r.flag('gci_no_extended_precision_processing_constraint_flag');
        r.flag('gci_no_ts_residual_coding_rice_constraint_flag');
        r.flag('gci_no_rrc_rice_extension_constraint_flag');
        r.flag('gci_no_persistent_rice_adaptation_constraint_flag');
        r.flag('gci_no_reverse_last_sig_coeff_constraint_flag');
        r.endBlock();
        usedAdditional = 6;
      }
      for (var ri = 0; ri < additionalBits - usedAdditional; ri++) {
        r.flag('gci_reserved_bit[' + ri + ']');
      }
      r.endBlock();
    }
    while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0) r.flag('gci_alignment_zero_bit');
    r.depth--;
    return out;
  }

  /** sps_subpic_info() — subpicture grid (HEIF/AVIF-style tiled VVC). */
  function parseSubpicInfo(r, info, ctuLog2) {
    var numSubpicsMinus1 = r.ue('sps_num_subpics_minus1');
    info.subpics = numSubpicsMinus1 + 1;
    var wCtu = Math.ceil(info.width / (1 << ctuLog2)) || 1;
    var hCtu = Math.ceil(info.height / (1 << ctuLog2)) || 1;
    var xBits = Math.ceil(Math.log(wCtu) / Math.LN2) || 1;
    var yBits = Math.ceil(Math.log(hCtu) / Math.LN2) || 1;
    var sameSize = 0;
    if (numSubpicsMinus1 > 0) {
      r.flag('sps_independent_subpics_flag');
      sameSize = r.flag('sps_subpic_same_size_flag');
    }
    for (var i = 0; i <= numSubpicsMinus1 && i < 64 && !sameSize; i++) {
      if (i > 0 && info.width > 0) r.u('sps_subpic_ctu_top_left_x[' + i + ']', xBits);
      if (i > 0 && info.height > 0) r.u('sps_subpic_ctu_top_left_y[' + i + ']', yBits);
      if (i < numSubpicsMinus1 && info.width > 0) r.u('sps_subpic_width_minus1[' + i + ']', xBits);
      if (i < numSubpicsMinus1 && info.height > 0) r.u('sps_subpic_height_minus1[' + i + ']', yBits);
    }
    var subpicIdLen = r.ue('sps_subpic_id_len_minus1') + 1;
    info.subpicIdLen = subpicIdLen;
    if (r.flag('sps_subpic_id_mapping_explicitly_signalled_flag')) {
      r.cond('sps_subpic_id_mapping_explicitly_signalled_flag');
      if (r.flag('sps_subpic_id_mapping_present_flag')) {
        r.cond('sps_subpic_id_mapping_present_flag');
        for (i = 0; i <= numSubpicsMinus1 && i < 64; i++) {
          r.u('sps_subpic_id[' + i + ']', subpicIdLen);
        }
        r.endBlock();
      }
      r.endBlock();
    }
  }

  /** ref_pic_list_struct( listIdx, rplsIdx ) — the short-term entries. */
  function refPicListStruct(r, listIdx, rplsIdx, longTerm, pocBits, numLists) {
    var tag = '[' + listIdx + '][' + rplsIdx + ']';
    r.depth++;
    r.group('ref_pic_list_struct( listIdx = ' + listIdx + ', rplsIdx = ' + rplsIdx + ' )');
    var entries = r.ue('num_ref_entries' + tag);
    var ltrpInHeader = 0;
    if (longTerm && rplsIdx < numLists && entries > 0) {
      ltrpInHeader = r.flag('ltrp_in_header_flag' + tag);
    }
    for (var i = 0; i < entries && i < 64; i++) {
      var shortTerm = true;
      if (longTerm && i > 0) shortTerm = !!r.flag('st_ref_pic_flag' + tag + '[' + i + ']');
      if (shortTerm) {
        var absDelta = r.ue('abs_delta_poc_st' + tag + '[' + i + ']');
        if (absDelta > 0) r.flag('strp_entry_sign_flag' + tag + '[' + i + ']');
      } else if (!ltrpInHeader) {
        r.u('rpls_poc_lsb_lt' + tag + '[' + i + ']', pocBits);
      }
    }
    r.depth--;
  }

  /* ------------------------------------------------------------ VPS / SPS */

  function parseVPS(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      info.vpsId = r.u('vps_video_parameter_set_id', 4);
      var maxLayers = r.u('vps_max_layers_minus1', 6) + 1;
      var maxSubLayers = r.u('vps_max_sublayers_minus1', 3) + 1;
      info.maxLayers = maxLayers; info.maxSubLayers = maxSubLayers;
      if (maxLayers > 1 && maxSubLayers > 1) {
        r.cond('vps_max_layers_minus1 > 0 && vps_max_sublayers_minus1 > 0');
        r.u('vps_default_ptl_dpb_hrd_max_tid_flag', 1);
        r.endBlock();
      }
      if (maxLayers > 1) {
        r.cond('vps_max_layers_minus1 > 0');
        r.flag('vps_all_independent_layers_flag');
        r.endBlock();
      }
      var independent = r.rows[r.rows.length - 1].value;
      for (var i = 0; i < maxLayers; i++) {
        r.u('vps_layer_id[' + i + ']', 6);
        if (i > 0 && !independent) {
          r.cond('i > 0 && !vps_all_independent_layers_flag');
          if (r.flag('vps_independent_layer_flag[' + i + ']')) { r.endBlock(); continue; }
          var maxTid = r.u('vps_max_tid_ref_present_flag[' + i + ']', 1);
          for (var j = 0; j < i; j++) {
            if (r.flag('vps_direct_ref_layer_flag[' + i + '][' + j + ']')) {
              r.cond('vps_direct_ref_layer_flag[ ' + i + ' ][ ' + j + ' ]');
              if (maxTid) {
                r.cond('vps_max_tid_ref_present_flag[ ' + i + ' ]');
                r.u('vps_max_tid_il_ref_pics_plus1[' + i + '][' + j + ']', 3);
                r.endBlock();
              }
              r.endBlock();
            }
          }
          r.endBlock();
        }
      }
      if (maxLayers > 1) {
        r.cond('vps_max_layers_minus1 > 0');
        if (r.flag('vps_each_layer_is_an_ols_flag')) { /* nothing further */ }
        else {
          r.group('else  /* !vps_each_layer_is_an_ols_flag */');
          r.depth++;
          if (maxSubLayers > 1) {
            r.cond('vps_max_sublayers_minus1 > 0');
            r.u('vps_ols_mode_idc', 2);
            r.endBlock();
          }
          r.u('vps_num_output_layer_sets_minus2', 8);
          r.endBlock();
        }
        r.endBlock();
      }
      if (maxSubLayers > 1) {
        r.cond('vps_max_sublayers_minus1 > 0');
        r.flag('vps_all_layers_same_num_sublayers_flag');
        r.endBlock();
      }
      parsePTL(r, info, 'ptl_', maxSubLayers - 1, true);
      r.trailing('rbsp_trailing_bits()');
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  function parseSPS(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      var spsId = r.u('sps_seq_parameter_set_id', 4);
      info.spsId = spsId;
      var vpsId = r.u('sps_video_parameter_set_id', 4);
      info.vpsId = vpsId;
      var maxSubLayersMinus1 = r.u('sps_max_sublayers_minus1', 3);
      info.maxSubLayers = maxSubLayersMinus1 + 1;

      var chromaFormat = r.u('sps_chroma_format_idc', 2);
      info.chromaFormatIdc = chromaFormat;
      info.chromaFormat = chromaFormat;
      r.note(CHROMA_FORMAT[chromaFormat] || 'reserved');

      var ctuLog2 = r.u('sps_log2_ctu_size_minus5', 2) + 5;
      info.ctuSize = 1 << ctuLog2;
      r.note('CTU ' + info.ctuSize + '×' + info.ctuSize);

      var ptlPresent = r.flag('sps_ptl_dpb_hrd_params_present_flag');
      if (ptlPresent) {
        r.cond('sps_ptl_dpb_hrd_params_present_flag');
        parsePTL(r, info, 'general_', maxSubLayersMinus1, true);
        r.endBlock();
      }

      r.flag('sps_gdr_enabled_flag');
      if (r.flag('sps_ref_pic_resampling_enabled_flag')) {
        r.cond('sps_ref_pic_resampling_enabled_flag');
        r.flag('sps_res_change_in_clvs_allowed_flag');
        r.endBlock();
      }

      info.width = r.ue('sps_pic_width_max_in_luma_samples');
      info.height = r.ue('sps_pic_height_max_in_luma_samples');
      r.note(info.width + ' × ' + info.height);

      if (r.flag('sps_conformance_window_flag')) {
        r.cond('sps_conformance_window_flag');
        var cl = r.ue('sps_conf_win_left_offset');
        var cr = r.ue('sps_conf_win_right_offset');
        var ct = r.ue('sps_conf_win_top_offset');
        var cb = r.ue('sps_conf_win_bottom_offset');
        var subW = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
        var subH = chromaFormat === 1 ? 2 : 1;
        info.confWindow = { left: cl, right: cr, top: ct, bottom: cb };
        info.codedWidth = info.width;
        info.codedHeight = info.height;
        info.width -= (cl + cr) * subW;
        info.height -= (ct + cb) * subH;
        r.note('visible ' + info.width + ' × ' + info.height);
        r.endBlock();
      }

      if (r.flag('sps_subpic_info_present_flag')) {
        r.cond('sps_subpic_info_present_flag');
        parseSubpicInfo(r, info, ctuLog2);
        r.endBlock();
      }

      info.bitDepth = r.ue('sps_bitdepth_minus8') + 8;
      info.bitDepthLuma = info.bitDepth;
      info.bitDepthChroma = info.bitDepth;
      r.note(info.bitDepth + '-bit, ' + (CHROMA_FORMAT[chromaFormat] || ''));
      r.flag('sps_entropy_coding_sync_enabled_flag');
      r.flag('sps_entry_point_offsets_present_flag');

      var pocBits = r.u('sps_log2_max_pic_order_cnt_lsb_minus4', 4) + 4;
      info.log2MaxPocLsb = pocBits;
      if (r.flag('sps_poc_msb_cycle_flag')) {
        r.cond('sps_poc_msb_cycle_flag');
        r.ue('sps_poc_msb_cycle_len_minus1');
        r.endBlock();
      }

      var extraPhBytes = r.u('sps_num_extra_ph_bytes', 2);
      if (extraPhBytes) {
        r.cond('sps_num_extra_ph_bytes > 0');
        for (var i = 0; i < extraPhBytes * 8; i++) r.flag('sps_extra_ph_bit_present_flag[' + i + ']');
        r.endBlock();
      }
      var extraShBytes = r.u('sps_num_extra_sh_bytes', 2);
      if (extraShBytes) {
        r.cond('sps_num_extra_sh_bytes > 0');
        for (i = 0; i < extraShBytes * 8; i++) r.flag('sps_extra_sh_bit_present_flag[' + i + ']');
        r.endBlock();
      }

      if (ptlPresent) {
        r.cond('sps_ptl_dpb_hrd_params_present_flag');
        var subLayerDpb = 0;
        if (maxSubLayersMinus1 > 0) subLayerDpb = r.flag('sps_sublayer_dpb_params_flag');
        r.depth++;
        r.group('dpb_parameters( MaxSubLayersMinus1 = ' + maxSubLayersMinus1 +
                ', subLayerInfoFlag = ' + subLayerDpb + ' )');
        for (i = subLayerDpb ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i++) {
          r.ue('dpb_max_dec_pic_buffering_minus1[' + i + ']');
          r.ue('dpb_max_num_reorder_pics[' + i + ']');
          r.ue('dpb_max_latency_increase_plus1[' + i + ']');
        }
        r.depth--;
        info.maxDecPicBuffering = 1;
        info.maxNumReorder = 0;
        r.endBlock();
      }

      r.ue('sps_log2_min_luma_coding_block_size_minus2');
      r.flag('sps_partition_constraints_override_enabled_flag');

      r.ue('sps_log2_diff_min_qt_min_cb_intra_slice_luma');
      var mttIntraLuma = r.ue('sps_max_mtt_hierarchy_depth_intra_slice_luma');
      if (mttIntraLuma > 0) {
        r.cond('sps_max_mtt_hierarchy_depth_intra_slice_luma > 0');
        r.ue('sps_log2_diff_max_bt_min_qt_intra_slice_luma');
        r.ue('sps_log2_diff_max_tt_min_qt_intra_slice_luma');
        r.endBlock();
      }
      if (chromaFormat !== 0) {
        r.cond('sps_chroma_format_idc != 0');
        if (r.flag('sps_qtbtt_dual_tree_intra_flag')) {
          r.cond('sps_qtbtt_dual_tree_intra_flag');
          r.ue('sps_log2_diff_min_qt_min_cb_intra_slice_chroma');
          var mttIntraChroma = r.ue('sps_max_mtt_hierarchy_depth_intra_slice_chroma');
          if (mttIntraChroma > 0) {
            r.cond('sps_max_mtt_hierarchy_depth_intra_slice_chroma > 0');
            r.ue('sps_log2_diff_max_bt_min_qt_intra_slice_chroma');
            r.ue('sps_log2_diff_max_tt_min_qt_intra_slice_chroma');
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }
      r.ue('sps_log2_diff_min_qt_min_cb_inter_slice');
      var mttInter = r.ue('sps_max_mtt_hierarchy_depth_inter_slice');
      if (mttInter > 0) {
        r.cond('sps_max_mtt_hierarchy_depth_inter_slice > 0');
        r.ue('sps_log2_diff_max_bt_min_qt_inter_slice');
        r.ue('sps_log2_diff_max_tt_min_qt_inter_slice');
        r.endBlock();
      }

      var maxTransform64 = 0;
      if (info.ctuSize > 32) {
        r.cond('CtbSizeY > 32');
        maxTransform64 = r.flag('sps_max_luma_transform_size_64_flag');
        r.endBlock();
      }
      var transformSkip = r.flag('sps_transform_skip_enabled_flag');
      if (transformSkip) {
        r.cond('sps_transform_skip_enabled_flag');
        r.ue('sps_log2_transform_skip_max_size_minus2');
        r.flag('sps_bdpcm_enabled_flag');
        r.endBlock();
      }
      if (r.flag('sps_mts_enabled_flag')) {
        r.cond('sps_mts_enabled_flag');
        r.flag('sps_explicit_mts_intra_enabled_flag');
        r.flag('sps_explicit_mts_inter_enabled_flag');
        r.endBlock();
      }
      var lfnst = r.flag('sps_lfnst_enabled_flag');

      if (chromaFormat !== 0) {
        r.cond('sps_chroma_format_idc != 0');
        var jointCbcr = r.flag('sps_joint_cbcr_enabled_flag');
        var numQpTables = r.flag('sps_same_qp_table_for_chroma_flag')
                        ? 1 : (jointCbcr ? 3 : 2);
        for (var qi = 0; qi < numQpTables; qi++) {
          r.se('sps_qp_table_start_minus26[' + qi + ']');
          var qpPoints = r.ue('sps_num_points_in_qp_table_minus1[' + qi + ']');
          for (var pj = 0; pj <= qpPoints && pj < 64; pj++) {
            r.ue('sps_delta_qp_in_val_minus1[' + qi + '][' + pj + ']');
            r.ue('sps_delta_qp_diff_val[' + qi + '][' + pj + ']');
          }
        }
        r.endBlock();
      }

      info.sao = r.flag('sps_sao_enabled_flag');
      info.alf = r.flag('sps_alf_enabled_flag');
      if (info.alf && chromaFormat !== 0) {
        r.cond('sps_alf_enabled_flag && sps_chroma_format_idc != 0');
        r.flag('sps_ccalf_enabled_flag');
        r.endBlock();
      }
      info.lmcs = r.flag('sps_lmcs_enabled_flag');
      info.weightedPred = r.flag('sps_weighted_pred_flag');
      r.flag('sps_weighted_bipred_flag');
      var longTerm = r.flag('sps_long_term_ref_pics_flag');
      if (vpsId > 0) {
        r.cond('sps_video_parameter_set_id > 0');
        r.flag('sps_inter_layer_prediction_enabled_flag');
        r.endBlock();
      }
      r.flag('sps_idr_rpl_present_flag');
      var rpl1Same = r.flag('sps_rpl1_same_as_rpl0_flag');
      var numRplLists = rpl1Same ? 1 : 2;
      if (!rpl1Same) r.cond('!sps_rpl1_same_as_rpl0_flag');
      for (i = 0; i < numRplLists; i++) {
        var listCount = r.ue('sps_num_ref_pic_lists[' + i + ']');
        for (var li = 0; li < listCount && li < 64; li++) {
          refPicListStruct(r, i, li, longTerm, pocBits, listCount);
        }
      }
      if (!rpl1Same) r.endBlock();

      r.flag('sps_ref_wraparound_enabled_flag');
      info.temporalMvp = r.flag('sps_temporal_mvp_enabled_flag');
      if (info.temporalMvp) {
        r.cond('sps_temporal_mvp_enabled_flag');
        r.flag('sps_sbtmvp_enabled_flag');
        r.endBlock();
      }
      var amvr = r.flag('sps_amvr_enabled_flag');
      if (r.flag('sps_bdof_enabled_flag')) {
        r.cond('sps_bdof_enabled_flag');
        r.flag('sps_bdof_control_present_in_ph_flag');
        r.endBlock();
      }
      r.flag('sps_smvd_enabled_flag');
      if (r.flag('sps_dmvr_enabled_flag')) {
        r.cond('sps_dmvr_enabled_flag');
        r.flag('sps_dmvr_control_present_in_ph_flag');
        r.endBlock();
      }
      if (r.flag('sps_mmvd_enabled_flag')) {
        r.cond('sps_mmvd_enabled_flag');
        r.flag('sps_mmvd_fullpel_only_enabled_flag');
        r.endBlock();
      }

      var maxMerge = 6 - r.ue('sps_six_minus_max_num_merge_cand');
      info.maxNumMergeCand = maxMerge;
      r.flag('sps_sbt_enabled_flag');
      if (r.flag('sps_affine_enabled_flag')) {
        r.cond('sps_affine_enabled_flag');
        r.ue('sps_five_minus_max_num_subblock_merge_cand');
        r.flag('sps_6param_affine_enabled_flag');
        if (amvr) {
          r.cond('sps_amvr_enabled_flag');
          r.flag('sps_affine_amvr_enabled_flag');
          r.endBlock();
        }
        if (r.flag('sps_affine_prof_enabled_flag')) {
          r.cond('sps_affine_prof_enabled_flag');
          r.flag('sps_prof_control_present_in_ph_flag');
          r.endBlock();
        }
        r.endBlock();
      }
      r.flag('sps_bcw_enabled_flag');
      r.flag('sps_ciip_enabled_flag');
      if (maxMerge >= 2) {
        r.cond('sps_max_num_merge_cand >= 2');
        if (r.flag('sps_gpm_enabled_flag') && maxMerge >= 3) {
          r.cond('sps_gpm_enabled_flag && sps_max_num_merge_cand >= 3');
          r.ue('sps_max_num_merge_cand_minus_max_num_gpm_cand');
          r.endBlock();
        }
        r.endBlock();
      }
      r.ue('sps_log2_parallel_merge_level_minus2');
      r.flag('sps_isp_enabled_flag');
      r.flag('sps_mrl_enabled_flag');
      r.flag('sps_mip_enabled_flag');
      if (chromaFormat !== 0) {
        r.cond('sps_chroma_format_idc != 0');
        r.flag('sps_cclm_enabled_flag');
        r.endBlock();
      }
      if (chromaFormat === 1) {
        r.cond('sps_chroma_format_idc == 1');
        r.flag('sps_chroma_horizontal_collocated_flag');
        r.flag('sps_chroma_vertical_collocated_flag');
        r.endBlock();
      }
      var palette = r.flag('sps_palette_enabled_flag');
      var act = 0;
      if (chromaFormat === 3 && !maxTransform64) {
        r.cond('sps_chroma_format_idc == 3 && !sps_max_luma_transform_size_64_flag');
        act = r.flag('sps_act_enabled_flag');
        r.endBlock();
      }
      if (transformSkip || palette) {
        r.cond('sps_transform_skip_enabled_flag || sps_palette_enabled_flag');
        r.ue('sps_min_qp_prime_ts');
        r.endBlock();
      }
      if (r.flag('sps_ibc_enabled_flag')) {
        r.cond('sps_ibc_enabled_flag');
        r.ue('sps_six_minus_max_num_ibc_merge_cand');
        r.endBlock();
      }
      if (r.flag('sps_ladf_enabled_flag')) {
        r.cond('sps_ladf_enabled_flag');
        var ladfIntervals = r.u('sps_num_ladf_intervals_minus2', 2) + 1;
        r.se('sps_ladf_lowest_interval_qp_offset');
        for (i = 0; i < ladfIntervals && i < 4; i++) {
          r.se('sps_ladf_qp_offset[' + i + ']');
          r.ue('sps_ladf_delta_threshold_minus1[' + i + ']');
        }
        r.endBlock();
      }
      var explicitScaling = r.flag('sps_explicit_scaling_list_enabled_flag');
      if (lfnst && explicitScaling) {
        r.cond('sps_lfnst_enabled_flag && sps_explicit_scaling_list_enabled_flag');
        r.flag('sps_scaling_matrix_for_lfnst_disabled_flag');
        r.endBlock();
      }
      var altColourDisabled = 0;
      if (act && explicitScaling) {
        r.cond('sps_act_enabled_flag && sps_explicit_scaling_list_enabled_flag');
        altColourDisabled = r.flag('sps_scaling_matrix_for_alternative_colour_space_disabled_flag');
        r.endBlock();
      }
      if (altColourDisabled) {
        r.cond('sps_scaling_matrix_for_alternative_colour_space_disabled_flag');
        r.flag('sps_scaling_matrix_designated_colour_space_flag');
        r.endBlock();
      }
      info.depQuant = r.flag('sps_dep_quant_enabled_flag');
      r.flag('sps_sign_data_hiding_enabled_flag');
      if (r.flag('sps_virtual_boundaries_enabled_flag')) {
        r.cond('sps_virtual_boundaries_enabled_flag');
        if (r.flag('sps_virtual_boundaries_present_flag')) {
          r.cond('sps_virtual_boundaries_present_flag');
          var numVbVert = r.ue('sps_num_ver_virtual_boundaries');
          for (i = 0; i < numVbVert && i < 16; i++) r.ue('sps_virtual_boundary_pos_x_minus1[' + i + ']');
          var numVbHor = r.ue('sps_num_hor_virtual_boundaries');
          for (i = 0; i < numVbHor && i < 16; i++) r.ue('sps_virtual_boundary_pos_y_minus1[' + i + ']');
          r.endBlock();
        }
        r.endBlock();
      }

      if (r.flag('sps_timing_hrd_params_present_flag')) {
        r.cond('sps_timing_hrd_params_present_flag');
        r.group('general_timing_hrd_parameters()');
        var numUnits = r.u('num_units_in_tick', 32);
        var timeScale = r.u('time_scale', 32);
        if (numUnits > 0) {
          info.fps = timeScale / numUnits;
          r.note(info.fps.toFixed(3) + ' fps');
        }
        var nalHrd = r.flag('general_nal_hrd_params_present_flag');
        var vclHrd = r.flag('general_vcl_hrd_params_present_flag');
        r.endBlock();
        r.endBlock();
        if (nalHrd || vclHrd) {
          r.rows.push({
            name: '… hrd_parameters()', syntax: '', bits: 0, value: '',
            note: 'not decoded — bit rate info unavailable',
            offset: (base || 0) + Math.floor(r.bitPos() / 8), depth: 0
          });
          info.incomplete = true;
          return { rows: r.rows, info: info };
        }
      }

      info.fieldSeq = r.flag('sps_field_seq_flag');
      info.scanType = info.fieldSeq ? 'Interlaced (field sequence)' : 'Progressive';
      var vuiPresent = r.flag('sps_vui_parameters_present_flag');
      info.vuiPresent = !!vuiPresent;
      if (vuiPresent) {
        r.cond('sps_vui_parameters_present_flag');
        var vuiPayloadSize = r.ue('sps_vui_payload_size_minus1') + 1;
        while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0) r.flag('sps_vui_alignment_zero_bit');
        r.depth++;
        r.group('vui_payload( payloadSize = ' + vuiPayloadSize + ' )');
        parseVUI(r, info, vuiPayloadSize);
        r.depth--;
        r.endBlock();
      }

      r.flag('sps_extension_flag');
      r.trailing('rbsp_trailing_bits()');
      info.incomplete = !!r.overrun;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  function parseVUI(r, info, payloadSize) {
    r.depth++;
    r.group('vui_parameters( payloadSize = ' + (payloadSize == null ? '—' : payloadSize) + ' )');
    var progressive = r.flag('vui_progressive_source_flag');
    var interlaced = r.flag('vui_interlaced_source_flag');
    r.flag('vui_non_packed_constraint_flag');
    r.flag('vui_non_projected_constraint_flag');
    if (progressive && !interlaced) info.scanType = 'Progressive';
    else if (interlaced) info.scanType = 'Interlaced';
    if (r.flag('vui_aspect_ratio_info_present_flag')) {
      r.cond('vui_aspect_ratio_info_present_flag');
      r.flag('vui_aspect_ratio_constant_flag');
      var arIdc = r.u('vui_aspect_ratio_idc', 8);
      var sar = ASPECT_RATIO[arIdc];
      if (arIdc === 255) {
        r.cond('vui_aspect_ratio_idc == 255');
        var sarW = r.u('vui_sar_width', 16);
        var sarH = r.u('vui_sar_height', 16);
        sar = sarW + ':' + sarH;
        r.endBlock();
      } else {
        r.note(sar || 'reserved');
      }
      if (sar) info.sar = sar;
      r.endBlock();
    }
    if (r.flag('vui_overscan_info_present_flag')) {
      r.cond('vui_overscan_info_present_flag');
      r.flag('vui_overscan_appropriate_flag');
      r.endBlock();
    }
    if (r.flag('vui_colour_description_present_flag')) {
      r.cond('vui_colour_description_present_flag');
      var primaries = r.u('vui_colour_primaries', 8);
      var transfer = r.u('vui_transfer_characteristics', 8);
      var matrix = r.u('vui_matrix_coeffs', 8);
      var fullRange = r.flag('vui_full_range_flag');
      r.note(COLOUR_PRIMARIES[primaries] || '');
      info.colour = {
        primaries: COLOUR_PRIMARIES[primaries] || ('index ' + primaries),
        transfer: TRANSFER_CHARACTERISTICS[transfer] || ('index ' + transfer),
        matrix: MATRIX_COEFFICIENTS[matrix] || ('index ' + matrix)
      };
      info.fullRange = !!fullRange;
      r.endBlock();
    }
    if (r.flag('vui_chroma_loc_info_present_flag')) {
      r.cond('vui_chroma_loc_info_present_flag');
      r.ue('vui_chroma_sample_loc_type_frame');
      if (chromaFormatIs420Or422(info)) {
        r.ue('vui_chroma_sample_loc_type_top_field');
        r.ue('vui_chroma_sample_loc_type_bottom_field');
      }
      r.endBlock();
    }
    r.depth--;
  }

  /** Chroma locations are only signalled for 4:2:0 / 4:2:2 streams. */
  function chromaFormatIs420Or422(info) {
    return info.chromaFormatIdc === 1 || info.chromaFormatIdc === 2;
  }

  /* ------------------------------------------------------------------ PPS */

  function parsePPS(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      var ppsId = r.u('pps_pic_parameter_set_id', 6);
      var spsId = r.u('pps_seq_parameter_set_id', 4);
      info.ppsId = ppsId; info.spsId = spsId;
      r.flag('pps_mixed_nalu_types_in_pic_flag');
      info.width = r.ue('pps_pic_width_in_luma_samples');
      info.height = r.ue('pps_pic_height_in_luma_samples');
      if (r.flag('pps_conformance_window_flag')) {
        r.cond('pps_conformance_window_flag');
        r.ue('pps_conf_win_left_offset');
        r.ue('pps_conf_win_right_offset');
        r.ue('pps_conf_win_top_offset');
        r.ue('pps_conf_win_bottom_offset');
        r.endBlock();
      }
      if (r.flag('pps_scaling_window_explicit_signalling_flag')) {
        r.cond('pps_scaling_window_explicit_signalling_flag');
        r.se('pps_scaling_win_left_offset');
        r.se('pps_scaling_win_right_offset');
        r.se('pps_scaling_win_top_offset');
        r.se('pps_scaling_win_bottom_offset');
        r.endBlock();
      }
      r.flag('pps_output_flag_present_flag');
      var noPartition = r.flag('pps_no_pic_partition_flag');
      if (!noPartition) {
        r.cond('!pps_no_pic_partition_flag');
        var ctuLog2 = r.u('pps_log2_ctu_size_minus5', 2) + 5;
        var numExpCols = r.ue('pps_num_exp_tile_columns_minus1') + 1;
        var numExpRows = r.ue('pps_num_exp_tile_rows_minus1') + 1;
        for (var i = 0; i < numExpCols && i < 64; i++) r.ue('pps_tile_column_width_minus1[' + i + ']');
        for (i = 0; i < numExpRows && i < 64; i++) r.ue('pps_tile_row_height_minus1[' + i + ']');
        var rectSlice = r.flag('pps_rect_slice_flag');
        if (rectSlice) {
          r.cond('pps_rect_slice_flag');
          if (!r.flag('pps_single_slice_per_subpic_flag')) {
            var numSlices = r.ue('pps_num_slices_in_pic_minus1');
            if (numSlices > 1) r.flag('pps_tile_idx_delta_present_flag');
            r.endBlock();
            r.endBlock();
            r.rows.push({
              name: '… slice layout', syntax: '', bits: 0, value: '',
              note: 'not decoded — ' + (numSlices + 1) + ' slices',
              offset: (base || 0) + Math.floor(r.bitPos() / 8), depth: r.depth
            });
            info.incomplete = true;
            return { rows: r.rows, info: info };
          }
          r.endBlock();
        } else {
          var numExpSlices = r.ue('pps_num_exp_slices_in_tile[0]');
          for (i = 0; i < numExpSlices && i < 16; i++) r.ue('pps_exp_slice_height_in_tiles_minus1[' + i + ']');
        }
        r.flag('pps_loop_filter_across_tiles_enabled_flag');
        r.endBlock();
        info.tiles = true;
        info.tileColumns = numExpCols;
        info.tileRows = numExpRows;
      }

      if (r.flag('pps_subpic_id_mapping_present_flag')) {
        r.cond('pps_subpic_id_mapping_present_flag');
        var numSubpicIds = r.ue('pps_num_subpics_minus1') + 1;
        var subpicIdLen = r.ue('pps_subpic_id_len_minus1') + 1;
        for (i = 0; i < numSubpicIds && i < 64; i++) {
          r.u('pps_subpic_id[' + i + ']', subpicIdLen);
        }
        r.endBlock();
      }
      info.cabacInitPresent = r.flag('pps_cabac_init_present_flag');
      r.ue('pps_num_ref_idx_default_active_minus1[0]');
      r.ue('pps_num_ref_idx_default_active_minus1[1]');
      r.flag('pps_rpl1_idx_present_flag');
      info.weightedPred = r.flag('pps_weighted_pred_flag');
      r.flag('pps_weighted_bipred_flag');
      r.flag('pps_ref_wraparound_enabled_flag');
      info.initQp = r.se('pps_init_qp_minus26') + 26;
      r.flag('pps_cu_qp_delta_enabled_flag');
      if (r.flag('pps_chroma_tool_offsets_present_flag')) {
        r.cond('pps_chroma_tool_offsets_present_flag');
        r.se('pps_cb_qp_offset');
        r.se('pps_cr_qp_offset');
        if (r.flag('pps_joint_cbcr_qp_offset_present_flag')) {
          r.cond('pps_joint_cbcr_qp_offset_present_flag');
          r.se('pps_joint_cbcr_qp_offset_value');
          r.endBlock();
        }
        r.flag('pps_slice_chroma_qp_offsets_present_flag');
        if (r.flag('pps_cu_chroma_qp_offset_list_enabled_flag')) {
          r.cond('pps_cu_chroma_qp_offset_list_enabled_flag');
          var numQpLists = r.ue('pps_chroma_qp_offset_list_len_minus1') + 1;
          for (i = 0; i < numQpLists && i < 32; i++) {
            r.se('pps_cb_qp_offset_list[' + i + ']');
            r.se('pps_cr_qp_offset_list[' + i + ']');
            r.se('pps_joint_cbcr_qp_offset_list[' + i + ']');
          }
          r.endBlock();
        }
        r.endBlock();
      }
      info.deblockingControlPresent = r.flag('pps_deblocking_filter_control_present_flag');
      if (info.deblockingControlPresent) {
        r.cond('pps_deblocking_filter_control_present_flag');
        r.flag('pps_deblocking_filter_override_enabled_flag');
        r.flag('pps_dbf_info_in_ph_flag');
        r.endBlock();
      }
      r.flag('pps_picture_header_extension_present_flag');
      r.flag('pps_slice_header_extension_present_flag');
      r.flag('pps_extension_flag');
      r.trailing('rbsp_trailing_bits()');
      info.incomplete = !!r.overrun;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /* -------------------------------------------------- picture header / APS */

  function parsePictureHeader(rbsp, base, ctx) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      var gdrOrIrap = r.flag('ph_gdr_or_irap_pic_flag');
      r.flag('ph_non_ref_pic_flag');
      if (gdrOrIrap) {
        r.cond('ph_gdr_or_irap_pic_flag');
        r.flag('ph_gdr_pic_flag');
        r.endBlock();
      }
      if (r.flag('ph_inter_slice_allowed_flag')) {
        r.cond('ph_inter_slice_allowed_flag');
        r.flag('ph_intra_slice_allowed_flag');
        r.endBlock();
      }
      var ppsId = r.u('ph_pic_parameter_set_id', 6);
      info.ppsId = ppsId;
      var pocBits = (ctx && ctx.sps && ctx.sps.log2MaxPocLsb) || 8;
      info.pocLsb = r.u('ph_pic_order_cnt_lsb', pocBits);
      info.type = gdrOrIrap ? 'GDR/IRAP' : 'non-IRAP';
      r.rows.push({
        name: '… ph_alf/sao/deblocking/… ', syntax: '', bits: 0, value: '',
        note: 'conditional picture-header flags not decoded',
        offset: (base || 0) + Math.floor(r.bitPos() / 8), depth: 0
      });
      info.incomplete = true;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  function parseAPS(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      var apsId = r.u('aps_params_type', 3);
      info.apsType = ['ALF', 'LMCS', 'SCALING'][apsId] || ('type ' + apsId);
      info.apsId = r.u('adaptation_parameter_set_id', 5);
      r.note(info.apsType + ' APS #' + info.apsId);
      r.flag('aps_chroma_present_flag');
      // The APS bodies are large tool-specific payloads; record the header and
      // stop rather than decoding a structure whose layout depends on the tool.
      info.bodyBytes = rbsp.length - Math.ceil(r.bitPos() / 8);
      return { rows: r.rows, info: info };
    } catch (e) {
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /* ------------------------------------------------------------------ SEI */

  function parseSEI(rbsp, base) {
    var tables = [];
    var info = {};
    var p = 0, guard = 0;
    try {
      while (p < rbsp.length - 1 && guard++ < 64) {
        var typeStart = p;
        var payloadType = 0;
        while (p < rbsp.length && rbsp[p] === 0xff) { payloadType += 255; p++; }
        if (p >= rbsp.length) break;
        payloadType += rbsp[p++];
        var sizeStart = p;
        var payloadSize = 0;
        while (p < rbsp.length && rbsp[p] === 0xff) { payloadSize += 255; p++; }
        if (p >= rbsp.length) break;
        payloadSize += rbsp[p++];
        var payloadStart = p;

        var rows = [
          { name: 'payload_type', syntax: 'u(8)*', bits: 8, value: payloadType,
            note: SEI_TYPES[payloadType] || 'reserved', offset: (base || 0) + typeStart, depth: 0 },
          { name: 'payload_size', syntax: 'u(8)*', bits: 8, value: payloadSize,
            note: '', offset: (base || 0) + sizeStart, depth: 0 }
        ];
        var extra = decodeSEI(rbsp, payloadStart, payloadSize, payloadType, base);
        rows = rows.concat(extra.rows);
        if (extra.info && extra.info.hdr) info.hdr = MA.hdrSEI.merge(info.hdr, extra.info.hdr);

        tables.push(syn('sei_message()',
          (SEI_TYPES[payloadType] || 'payload type ' + payloadType) + ', ' + payloadSize +
          ' bytes (message ' + tables.length + ')', rows));
        p = payloadStart + payloadSize;
      }
    } catch (e) { /* keep the messages already decoded */ }
    return { tables: tables, info: info };
  }

  function decodeSEI(data, start, size, type, base) {
    var rows = [], info = {};
    try {
      if (type === 5) {
        var uuid = new MA.ByteReader(data).guid(start);
        rows.push({ name: 'uuid_iso_iec_11578', syntax: 'u(128)', bits: 128, value: uuid,
                    note: 'unregistered user data', offset: (base || 0) + start, depth: 0 });
        var text = '';
        for (var i = 16; i < size; i++) {
          var c = data[start + i];
          text += (c >= 32 && c < 127) ? String.fromCharCode(c) : '.';
        }
        if (text) rows.push({ name: 'user_data_payload_byte[]', syntax: '', bits: (size - 16) * 8,
                              value: text.slice(0, 200), note: '', offset: (base || 0) + start + 16, depth: 0 });
      } else if (type === 1) {
        var r = new SR(data, { offset: start, length: size, base: base || 0, epb: false });
        r.u('pic_struct', 4);
        r.u('source_scan_type', 2);
        r.flag('duplicate_flag');
        rows = r.rows;
      } else if (type === 137 || type === 144 || type === 147 ||
                 type === 148 || type === 149 || type === 4) {
        // HDR payloads (ST 2086 MDCV, CLLI, alt transfer, ambient, CCV and
        // T.35 ST 2094-10/40, SL-HDR, HDR Vivid) — shared with AVC/HEVC.
        var hh = MA.hdrSEI.decodePayload(type, data, start, size, base || 0);
        rows = hh.rows;
        if (hh.hdr && Object.keys(hh.hdr).length) info.hdr = hh.hdr;
      } else if (type === 132) {
        var r4 = new SR(data, { offset: start, length: size, base: base || 0, epb: false });
        r4.u('hash_type', 8);
        r4.note(['md5 (16 bytes)', 'crc (2 bytes)', 'checksum (4 bytes)'][r4.rows[0].value] || 'reserved');
        rows = r4.rows;
      } else if (type === 129) {
        var r5 = new SR(data, { offset: start, length: size, base: base || 0, epb: false });
        r5.flag('aps_params_type_present_flag');
        rows = r5.rows;
      }
    } catch (e) { /* payload shorter than its declared structure */ }
    return { rows: rows, info: info };
  }

  /* ------------------------------------------------------- configuration */

  /** VVCDecoderConfigurationRecord (vvcC box, ISO/IEC 14496-15 §8.3.3.1). */
  /**
   * Parse the NAL-unit array list of a vvcC record starting at byte `pos`.
   * Each array is completeness(1) reserved(1) NAL_unit_type(5), a u16 count,
   * then per NAL a u16 length and the NAL payload. Returns the position just
   * past the last array, or -1 when the list does not parse cleanly (used by
   * the rescan to reject misaligned start offsets). Only parameter-set types
   * are accepted, which is what a config record may carry.
   */
  function parseVvcArrays(data, pos, end, out, rows, spsInfo) {
    var guard = 0;
    while (pos < end && guard++ < 64) {
      var nalType = data[pos] & 0x1f;
      if (nalType < 12 || nalType > 18) return -1;
      if (pos + 3 > end) return -1;
      var numNalus = (data[pos + 1] << 8) | data[pos + 2];
      pos += 3;
      for (var n = 0; n < numNalus && n < 64; n++) {
        if (pos + 2 > end) return -1;
        var len = (data[pos] << 8) | data[pos + 1];
        pos += 2;
        if (len <= 0 || pos + len > end) return -1;
        var payload = data.subarray(pos, pos + len);
        out.sets.push({ type: nalType, data: payload, offset: pos });
        var parsed = parseSet(payload, nalType, pos);
        if (parsed) {
          rows.push.apply(rows, parsed.rows);
          if (nalType === 15 || nalType === 12) {
            out.spsTables.push(syn('SPS[' + n + '] sps_seq_parameter_set_rbsp()',
              'declared ' + len + ' bytes @ ' + MA.hex(pos, 8), parsed.rows));
            Object.assign(spsInfo, parsed.info);
          } else if (nalType === 16) {
            out.ppsTables.push(syn('PPS[' + n + '] pps_pic_parameter_set_rbsp()',
              'declared ' + len + ' bytes @ ' + MA.hex(pos, 8), parsed.rows));
          } else if (nalType === 14) {
            out.vpsTables.push(syn('VPS[' + n + '] vps_video_parameter_set_rbsp()',
              'declared ' + len + ' bytes @ ' + MA.hex(pos, 8), parsed.rows));
          }
        }
        pos += len;
      }
    }
    return pos;
  }

  function parseVVCC(br, end, base) {
    var start = br.pos;
    if (base == null) base = br.base + start;
    var r = new SR(br.u8, { offset: start, length: end - start, epb: false, base: base });
    var out = { sets: [], lengthSize: 4, info: {}, spsTables: [], ppsTables: [], vpsTables: [] };
    var rows = [];
    try {
      var version = r.u('configurationVersion', 8);
      out.version = version;
      r.u('reserved_zero_6bits', 6);
      r.u('lengthSizeMinusOne', 2);
      out.lengthSize = r.rows[r.rows.length - 1].value + 1;
      r.note(out.lengthSize + '-byte NAL length prefix');
      r.u('ptl_present_flag', 1);
      var ptlPresent = r.rows[r.rows.length - 1].value;
      if (ptlPresent) {
        var trackId = r.u('ols_idx', 9);
        r.note('operating layer set ' + trackId);
        r.u('num_sublayers', 3);
        r.u('constant_frame_rate', 2);
        r.u('chroma_format_idc', 2);
        r.u('bit_depth_minus8', 3);
        out.info.chromaFormatIdc = r.rows[r.rows.length - 2].value;
        out.info.bitDepth = r.rows[r.rows.length - 1].value + 8;
        r.u('reserved_zero_5bits', 5);
        r.u('numTemporalLayers', 3);
        r.u('lengthSizeMinusOne', 2);
        out.lengthSize = r.rows[r.rows.length - 1].value + 1;
        r.u('ptl_num_bytes', 16);
        var ptlBytes = r.rows[r.rows.length - 1].value;
        if (ptlBytes > 0 && r.bytePos() + ptlBytes <= end) r.skip(ptlBytes * 8);
      }
      r.u('numOfArrays', 8);
      r.note(r.rows[r.rows.length - 1].value + ' NAL unit arrays');

      // Try the declared array-list offset first. A draft or vendor config
      // record can misplace the PTL block (this file, configurationVersion 0,
      // is one), leaving numOfArrays pointing at the wrong byte — so when the
      // declared offset does not decode to a clean, box-filling list, the
      // payload is rescanned for one.
      var candidates = [r.bytePos()];
      for (var q = start; q + 4 <= end; q++) candidates.push(q);
      var spsInfo = {}, done = false;
      for (var c = 0; c < candidates.length && !done; c++) {
        out.sets.length = 0;
        out.spsTables.length = 0; out.ppsTables.length = 0; out.vpsTables.length = 0;
        rows.length = 0;
        for (var k in spsInfo) delete spsInfo[k];
        if (parseVvcArrays(br.u8, candidates[c], end, out, rows, spsInfo) === end && out.sets.length) {
          Object.assign(out.info, spsInfo);
          done = true;
        }
      }
      out.table = syn('VVCDecoderConfigurationRecord', 'ISO/IEC 14496-15 §8.3.3.1 — vvcC', rows);
    } catch (e) {
      out.table = syn('VVCDecoderConfigurationRecord', 'parse stopped early', r.rows.concat([{
        name: 'error', syntax: '', bits: '', value: String(e && e.message || e), note: '', offset: base, depth: 0
      }]));
    }
    return out;
  }

  /** Parse one stored parameter set — the 2-byte VVC NAL header is skipped. */
  function parseSet(payload, nalType, absOffset) {
    if (payload.length < 3) return null;
    var rbsp = MA.unescapeRbsp(payload, 2, payload.length);
    try {
      if (nalType === 15 || nalType === 12) return parseSPS(rbsp, absOffset + 2);
      if (nalType === 16) return parsePPS(rbsp, absOffset + 2);
      if (nalType === 14) return parseVPS(rbsp, absOffset + 2);
      if (nalType === 19) return parsePictureHeader(rbsp, absOffset + 2);
      if (nalType === 17 || nalType === 18) return parseAPS(rbsp, absOffset + 2);
    } catch (e) { /* fall through */ }
    return null;
  }

  function parseNAL(data, off, end, ctx) {
    if (end - off < 2) return { type: -1, tables: [], info: {} };
    var b0 = data[off], b1 = data[off + 1];
    var forbidden = (b0 >> 7) & 1;
    var reservedZero = (b0 >> 6) & 1;
    var type = (b1 >> 3) & 0x1f;
    var layerId = ((b0 & 0x3f) << 2) | ((b1 >> 5) & 0x03);
    var tidPlus1 = b1 & 0x07;
    var info = { type: type, name: nalTypeName(type), layerId: layerId,
                 temporalId: tidPlus1 - 1, isIrap: IRAP_TYPES.indexOf(type) >= 0 };

    var headerRows = [
      { name: 'forbidden_zero_bit', syntax: 'u(1)', bits: 1, value: forbidden, note: '', offset: off, depth: 0 },
      { name: 'nuh_reserved_zero_bit', syntax: 'u(1)', bits: 1, value: reservedZero, note: 'must be 0', offset: off, depth: 0 },
      { name: 'nal_unit_type', syntax: 'u(5)', bits: 5, value: type, note: nalTypeName(type), offset: off + 1, depth: 0 },
      { name: 'nuh_layer_id', syntax: 'u(6)', bits: 6, value: layerId, note: '', offset: off + 1, depth: 0 },
      { name: 'nuh_temporal_id_plus1', syntax: 'u(3)', bits: 3, value: tidPlus1,
        note: 'TemporalId = ' + (tidPlus1 - 1), offset: off + 1, depth: 0 }
    ];
    var tables = [];
    var rbsp = MA.unescapeRbsp(data, off + 2, end);
    var base = off + 2;
    var body = null;

    if (type === 15 || type === 12) {
      body = parseSPS(rbsp, base);
      info.kind = 'sps';
      Object.assign(info, body.info);
      tables.push(syn('sps_seq_parameter_set_rbsp()', 'NAL unit type ' + type + ' — ' + nalTypeName(type),
                      headerRows.concat(body.rows)));
    } else if (type === 16) {
      body = parsePPS(rbsp, base);
      info.kind = 'pps';
      Object.assign(info, body.info);
      tables.push(syn('pps_pic_parameter_set_rbsp()', 'NAL unit type 16 — Picture Parameter Set',
                      headerRows.concat(body.rows)));
    } else if (type === 14) {
      body = parseVPS(rbsp, base);
      info.kind = 'vps';
      Object.assign(info, body.info);
      tables.push(syn('vps_video_parameter_set_rbsp()', 'NAL unit type 14 — Video Parameter Set',
                      headerRows.concat(body.rows)));
    } else if (type === 19) {
      body = parsePictureHeader(rbsp, base, ctx);
      info.kind = 'ph';
      Object.assign(info, body.info);
      tables.push(syn('picture_header_structure()', 'NAL unit type 19 — Picture Header',
                      headerRows.concat(body.rows)));
    } else if (type === 17 || type === 18) {
      body = parseAPS(rbsp, base);
      info.kind = 'aps';
      Object.assign(info, body.info);
      tables.push(syn('adaptation_parameter_set_rbsp()', 'NAL unit type ' + type, headerRows.concat(body.rows)));
    } else if (type === 23 || type === 24) {
      var sei = parseSEI(rbsp, base);
      info.kind = 'sei';
      if (sei.info && sei.info.hdr) info.hdr = sei.info.hdr;
      tables.push(syn('sei_rbsp()', 'NAL unit type ' + type + ' — ' + nalTypeName(type), headerRows));
      tables = tables.concat(sei.tables);
    } else if (type === 20) {
      var r = new SR(rbsp, { base: base, epb: false });
      r.u('aud_irap_or_gdr_flag', 1);
      r.u('aud_pic_type', 3);
      info.kind = 'aud';
      tables.push(syn('access_unit_delimiter_rbsp()', 'NAL unit type 20', headerRows.concat(r.rows)));
    } else {
      info.kind = 'other';
      tables.push(syn('nal_unit( NumBytesInNalUnit = ' + (end - off) + ' )',
        nalTypeName(type) + ', ' + (end - off) + ' bytes', headerRows));
    }
    return { type: type, name: nalTypeName(type), tables: tables, info: info };
  }

  function makeContext() { return { codec: 'h266', sps: null, pps: null }; }

  function ctxFromConfig(cfg) {
    var ctx = makeContext();
    cfg.sets.forEach(function (s) {
      if (s.type === 15 || s.type === 12) {
        var r = parseSet(s.data, s.type, s.offset);
        if (r && r.info) ctx.sps = r.info;
      } else if (s.type === 16) {
        var p = parseSet(s.data, s.type, s.offset);
        if (p && p.info) ctx.pps = p.info;
      }
    });
    return ctx;
  }

  /**
   * Split a VVC sample into its NAL units. The configured NAL length size is
   * honoured first, but a mis-declared vvcC lengthSizeMinusOne (a draft or
   * vendor config record) would otherwise leave the sample undecodable — so
   * when the declared size yields no clean split, the other sizes and Annex B
   * are tried in turn and the first clean split wins.
   */
  function splitSampleNals(payload, spec) {
    function annexB() {
      return MA.annexBUnits(payload, payload.length).map(function (u) {
        return { payloadOff: u.start, payloadLen: u.end - u.start,
                 type: (payload[u.start + 1] >> 3) & 0x1f };
      });
    }
    if (spec.annexB) return annexB();

    var order = [spec.lengthSize || 4, 4, 3, 2, 1];
    var tried = {};
    for (var k = 0; k < order.length; k++) {
      var ls = order[k];
      if (tried[ls]) continue;
      tried[ls] = 1;
      var nals = MA.splitLengthPrefixedNals(payload, ls, 2, 0, payload.length);
      // A clean split has at least one NAL and no truncated tail.
      var clean = nals.length > 0;
      for (var i = 0; i < nals.length; i++) {
        if (nals[i].type < 0) { clean = false; break; }
      }
      if (clean) {
        return nals.map(function (n) {
          return { payloadOff: n.payloadOff, payloadLen: n.payloadLen, type: n.type };
        });
      }
    }
    return annexB();
  }

  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var ctx = spec.ctx || makeContext();
    var tables = [], seen = {};
    var nals = splitSampleNals(payload, spec);

    for (var i = 0; i < nals.length && i < 64; i++) {
      var n = nals[i];
      if (n.type < 0) continue;
      var res = parseNAL(payload, n.payloadOff, n.payloadOff + n.payloadLen, ctx);
      if (res.type === 15 || res.type === 16) {
        if (seen[res.type]) continue;
        seen[res.type] = 1;
        ctx[res.type === 15 ? 'sps' : 'pps'] = res.info;
      }
      tables = tables.concat(res.tables);
    }
    if (!tables.length) {
      tables.push(syn('sample', 'No VVC NAL unit could be extracted.', [
        { name: 'length', syntax: '', bits: payload.length * 8, value: payload.length + ' bytes',
          note: '', offset: spec.base || 0, depth: 0 }
      ]));
    }
    return tables;
  }

  /** Full analysis of a raw Annex-B VVC elementary stream. */
  function analyzeAnnexB(data, ctxIn) {
    var units = MA.annexBUnits(data, data.length);
    var ctx = ctxIn || makeContext();
    var tables = [], frames = [];
    var info = { nalCount: units.length };
    var irapCount = 0;

    for (var i = 0; i < units.length; i++) {
      var u = units[i];
      var res = parseNAL(data, u.start, u.end, ctx);
      if (res.type < 0) continue;
      if (res.info.kind === 'sps') {
        ctx.sps = res.info;
        Object.assign(info, {
          width: res.info.width, height: res.info.height,
          profile: res.info.profile, level: res.info.level,
          bitDepth: res.info.bitDepth, fps: res.info.fps,
          chromaFormat: res.info.chromaFormatIdc,
          bitDepthLuma: res.info.bitDepthLuma, bitDepthChroma: res.info.bitDepthChroma,
          sar: res.info.sar, fullRange: res.info.fullRange, colour: res.info.colour,
          scanType: res.info.scanType, generalTierFlag: res.info.generalTierFlag,
          codedHeight: res.info.codedHeight
        });
        if (tables.length < 6) tables = tables.concat(res.tables);
      } else if (res.info.kind === 'pps') {
        ctx.pps = res.info;
        if (tables.length < 6) tables = tables.concat(res.tables);
      } else if (res.info.kind === 'vps') {
        if (tables.length < 6) tables = tables.concat(res.tables);
      } else if (res.info.kind === 'sei') {
        if (res.info.hdr) info.hdr = MA.hdrSEI.merge(info.hdr, res.info.hdr);
        frames.push({
          index: frames.length, type: 'SEI', keyframe: false, codec: 'h266',
          offset: u.sc, size: u.len, nalType: res.type,
          syntax: { codec: 'h266', kind: 'annexb', base: u.sc, offset: u.sc, size: u.len,
                    _cached: res.tables }
        });
      } else if (res.type <= 11) {
        var isKey = res.info.isIrap;
        if (isKey) irapCount++;
        frames.push({
          index: frames.length,
          type: isKey ? 'I' : 'P/B',
          keyframe: isKey,
          codec: 'h266',
          offset: u.sc, size: u.len,
          nalType: res.type,
          frameNum: i,
          syntax: { codec: 'h266', kind: 'annexb', base: u.sc, offset: u.sc, size: u.len }
        });
      }
    }
    info.irapCount = irapCount;
    var track = {
      id: 1, type: 'video', codec: 'h266', codecName: 'H.266 / VVC',
      profile: info.profile, level: info.level,
      width: info.width, height: info.height, fps: info.fps,
      sampleCount: frames.length,
      extra: []
    };
    var hdrSummary = MA.hdrSEI.summarize(info.hdr, info.colour);
    if (hdrSummary.formats.length) {
      track.hdr = info.hdr;
      track.extra = hdrSummary.extras;
    }
    return { tables: tables, frames: frames, track: track, info: info, ctx: ctx };
  }

  MA.registerCodec('h266', {
    id: 'h266',
    name: 'H.266 / VVC',
    nalTypeName: nalTypeName,
    parseNAL: parseNAL,
    parseSPS: parseSPS,
    parsePPS: parsePPS,
    parseVPS: parseVPS,
    parsePictureHeader: parsePictureHeader,
    parseSEI: parseSEI,
    parseVVCC: parseVVCC,
    ctxFromConfig: ctxFromConfig,
    makeContext: makeContext,
    buildSampleSyntax: buildSampleSyntax,
    analyzeAnnexB: analyzeAnnexB
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
