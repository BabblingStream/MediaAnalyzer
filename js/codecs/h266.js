/* ============================================================================
 * MediaAnalyzer — codecs/h266.js
 *
 * H.266 / VVC syntax parsing (ITU-T Rec. H.266 | ISO/IEC 23090-3).
 *
 * VVC differs from HEVC in ways that break naive reuse of the H.265 reader:
 *   - the NAL header is 16 bits, not 8: forbidden(1) nuh_reserved_zero_bit(1)
 *     nuh_layer_id(6) nal_unit_type(5) nuh_temporal_id_plus1(3);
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
    0: 'TRAIL', 1: 'STSA', 2: 'RADL', 3: 'RASL', 4: 'RSV_VCL_4',
    5: 'RSV_VCL_5', 6: 'RSV_VCL_6', 7: 'IDR_W_RADL', 8: 'IDR_N_LP',
    9: 'CRA', 10: 'GDR', 11: 'RSV_IRAP_11', 12: 'OPI',
    13: 'DCI', 14: 'VPS', 15: 'SPS', 16: 'PPS', 17: 'PREFIX_APS',
    18: 'SUFFIX_APS', 19: 'PH', 20: 'AUD', 21: 'EOS', 22: 'EOB',
    23: 'PREFIX_SEI', 24: 'SUFFIX_SEI', 25: 'FD'
  };
  function nalTypeName(t) {
    if (NAL_TYPES[t] != null) return NAL_TYPES[t];
    return t <= 11 ? 'Reserved (VCL)' : 'Reserved (non-VCL)';
  }

  /** CeilLog2 with an epsilon guard — Math.log(n)/Math.LN2 can return
   *  3.0000000000000004 for exact powers of two, which would over-read one
   *  bit in every u(v) derived from it. */
  function ceilLog2(n) {
    var l = Math.log(n) / Math.LN2;
    var r = Math.round(l);
    return (Math.abs(l - r) < 1e-9) ? r : Math.ceil(l);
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
    r.group('profile_tier_level( profileTierPresentFlag = ' + (profileTierPresentFlag ? 1 : 0) +
            ', MaxNumSubLayersMinus1 = ' + maxSubLayersMinus1 + ' )');
    r.depth++;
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
    /* 7.3.3.1 — bare for( i = MaxNumSubLayersMinus1 − 1; i >= 0; i-- ), no if(). */
    for (var i = maxSubLayersMinus1 - 1; i >= 0; i--) {
      subPresent[i] = r.flag('ptl_sublayer_level_present_flag[' + i + ']');
    }
    while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0) r.flag('ptl_reserved_zero_bit');
    for (i = maxSubLayersMinus1 - 1; i >= 0; i--) {
      if (subPresent[i]) {
        r.cond('ptl_sublayer_level_present_flag[ ' + i + ' ]');
        r.u('sublayer_level_idc[' + i + ']', 8);
        r.endBlock();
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
    r.group('general_constraints_info()');
    r.depth++;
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
    var ctuSize = 1 << ctuLog2;
    var wCtu = Math.ceil(info.width / ctuSize) || 1;
    var hCtu = Math.ceil(info.height / ctuSize) || 1;
    var xBits = ceilLog2(wCtu) || 1;
    var yBits = ceilLog2(hCtu) || 1;
    var sameSize = 0, independent = 0;
    if (numSubpicsMinus1 > 0) {
      r.cond('sps_num_subpics_minus1 > 0');
      independent = r.flag('sps_independent_subpics_flag');
      sameSize = r.flag('sps_subpic_same_size_flag');
      r.endBlock();
    }
    var picW = wCtu, picH = hCtu;
    var geo = [];
    for (var i = 0; numSubpicsMinus1 > 0 && i <= numSubpicsMinus1 && i < 64; i++) {
      var sx = 0, sy = 0, sw = picW, sh = picH;
      if (!sameSize || i === 0) {
        r.cond('!sps_subpic_same_size_flag || i == 0');
        if (i > 0 && info.width > ctuSize) sx = r.u('sps_subpic_ctu_top_left_x[' + i + ']', xBits);
        if (i > 0 && info.height > ctuSize) sy = r.u('sps_subpic_ctu_top_left_y[' + i + ']', yBits);
        if (i < numSubpicsMinus1 && info.width > ctuSize) {
          sw = r.u('sps_subpic_width_minus1[' + i + ']', xBits) + 1;
        }
        if (i < numSubpicsMinus1 && info.height > ctuSize) {
          sh = r.u('sps_subpic_height_minus1[' + i + ']', yBits) + 1;
        }
        r.endBlock();
      }
      if (!independent) {
        r.cond('!sps_independent_subpics_flag');
        r.flag('sps_subpic_treated_as_pic_flag[' + i + ']');
        r.flag('sps_loop_filter_across_subpic_enabled_flag[' + i + ']');
        r.endBlock();
      }
      geo.push({ x: sx, y: sy, w: sw, h: sh });
    }
    if (sameSize && geo.length > 1) {
      var gw = geo[0].w || picW, gh = geo[0].h || picH;
      var cols = Math.max(1, Math.floor(picW / gw));
      for (i = 0; i < geo.length; i++) {
        geo[i] = {
          x: (i % cols) * gw, y: Math.floor(i / cols) * gh, w: gw, h: gh
        };
      }
    } else if (geo.length > 1) {
      var last = geo[geo.length - 1];
      last.w = Math.max(1, picW - last.x);
      last.h = Math.max(1, picH - last.y);
    }
    info.subpicGeo = geo;
    info.picWctbs = picW;
    info.picHctbs = picH;
    var subpicIdLen = r.ue('sps_subpic_id_len_minus1') + 1;
    info.subpicIdLen = subpicIdLen;
    var ids = [];
    for (i = 0; i < info.subpics; i++) ids[i] = i;
    if (r.flag('sps_subpic_id_mapping_explicitly_signalled_flag')) {
      r.cond('sps_subpic_id_mapping_explicitly_signalled_flag');
      if (r.flag('sps_subpic_id_mapping_present_flag')) {
        r.cond('sps_subpic_id_mapping_present_flag');
        for (i = 0; i < info.subpics && i < 64; i++) {
          ids[i] = r.u('sps_subpic_id[' + i + ']', subpicIdLen);
        }
        r.endBlock();
      }
      r.endBlock();
    }
    info.subpicIds = ids;
  }

  /** ref_pic_list_struct( listIdx, rplsIdx ) — 7.3.10. */
  function refPicListStruct(r, listIdx, rplsIdx, longTerm, pocBits, numLists, interLayer,
                            weighted) {
    var tag = '[' + listIdx + '][' + rplsIdx + ']';
    r.group('ref_pic_list_struct( listIdx = ' + listIdx + ', rplsIdx = ' + rplsIdx + ' )');
    r.depth++;
    var entries = r.ue('num_ref_entries' + tag);
    var ltrpInHeader = 0;
    if (longTerm && rplsIdx < numLists && entries > 0) {
      r.cond('sps_long_term_ref_pics_flag && rplsIdx < sps_num_ref_pic_lists[ ' + listIdx +
             ' ] && num_ref_entries' + tag + ' > 0');
      ltrpInHeader = r.flag('ltrp_in_header_flag' + tag);
      r.endBlock();
    }
    var ltrpCount = 0, pocLsbLt = [];
    for (var i = 0; i < entries && i < 64; i++) {
      var inter = 0;
      if (interLayer) {
        r.cond('sps_inter_layer_prediction_enabled_flag');
        inter = r.flag('inter_layer_ref_pic_flag' + tag + '[' + i + ']');
        r.endBlock();
      }
      if (inter) {
        r.cond('inter_layer_ref_pic_flag' + tag + '[ ' + i + ' ]');
        r.ue('ilrp_idx' + tag + '[' + i + ']');
        r.endBlock();
        continue;
      }
      var shortTerm = 1;
      if (longTerm) {
        r.cond('sps_long_term_ref_pics_flag');
        shortTerm = r.flag('st_ref_pic_flag' + tag + '[' + i + ']');
        r.endBlock();
      }
      if (shortTerm) {
        var absDelta = r.ue('abs_delta_poc_st' + tag + '[' + i + ']');
        /* 7.3.11 — sign is present when AbsDeltaPocSt > 0; for entries other
         * than the first under weighted prediction AbsDeltaPocSt is the raw
         * value, otherwise it is abs_delta_poc_st + 1 (always > 0). */
        var absEffective = (weighted && i !== 0) ? absDelta : absDelta + 1;
        if (absEffective > 0) {
          r.cond('AbsDeltaPocSt' + tag + '[ ' + i + ' ] > 0');
          r.flag('strp_entry_sign_flag' + tag + '[' + i + ']');
          r.endBlock();
        }
      } else {
        ltrpCount++;
        if (!ltrpInHeader) {
          r.cond('!ltrp_in_header_flag' + tag);
          pocLsbLt.push(r.u('rpls_poc_lsb_lt' + tag + '[' + i + ']', pocBits));
          r.endBlock();
        }
      }
    }
    r.depth--;
    return {
      entries: entries, ltrpInHeader: !!ltrpInHeader,
      ltrpCount: ltrpCount, pocLsbLt: pocLsbLt
    };
  }

  /**
   * ref_pic_lists() — 7.3.9. Returns the active list sizes and LTRP state so
   * sh_num_ref_idx_active_override_flag / pred_weight_table() can be sized.
   */
  function readRefPicLists(r, sps, pps, out) {
    r.group('ref_pic_lists()');
    r.depth++;
    var rpls = sps.rpls || [[], []];
    var numRpl = sps.numRpl || [0, 0];
    var pocBits = sps.log2MaxPocLsb || 8;
    var st = { entries: [0, 0], rplIdx: [0, 0], rpl: [null, null] };
    var prevSpsFlag = 0;
    for (var i = 0; i < 2; i++) {
      var spsFlag = 0;
      var present = numRpl[i] > 0 && (i === 0 || (i === 1 && pps.rpl1IdxPresent));
      if (present) {
        r.cond('sps_num_ref_pic_lists[ ' + i + ' ] > 0' +
               (i === 1 ? ' && pps_rpl1_idx_present_flag' : ''));
        spsFlag = r.flag('rpl_sps_flag[' + i + ']');
        r.endBlock();
      } else if (i === 1 && numRpl[1] > 0) {
        r.note('rpl_sps_flag[ 1 ] inferred = rpl_sps_flag[ 0 ]');
        spsFlag = prevSpsFlag;
      }
      prevSpsFlag = spsFlag;
      if (spsFlag) {
        if (numRpl[i] > 1 && (i === 0 || (i === 1 && pps.rpl1IdxPresent))) {
          r.cond('sps_num_ref_pic_lists[ ' + i + ' ] > 1' +
                 (i === 1 ? ' && pps_rpl1_idx_present_flag' : ''));
          var bits = ceilLog2(numRpl[i]) || 1;
          st.rplIdx[i] = r.u('rpl_idx[' + i + ']', bits);
          r.endBlock();
        } else if (i === 1 && numRpl[1] > 1) {
          /* 7.4.4.3 — rpl_sps_flag[ 1 ] == 1 with pps_rpl1_idx_present_flag
           * == 0 infers rpl_idx[ 1 ] = rpl_idx[ 0 ]. */
          r.note('rpl_idx[ 1 ] inferred = rpl_idx[ 0 ] ( ' + st.rplIdx[0] + ' )');
          st.rplIdx[i] = st.rplIdx[0];
        }
        st.rpl[i] = (rpls[i] && rpls[i][st.rplIdx[i]]) || null;
      } else {
        st.rpl[i] = refPicListStruct(r, i, numRpl[i], sps.longTerm, pocBits,
                                     numRpl[i], sps.interLayer,
                                     sps.weightedPred || sps.weightedBipred);
      }
      var rpl = st.rpl[i];
      st.entries[i] = rpl ? rpl.entries : 0;
      var nLtrp = rpl ? rpl.ltrpCount : 0;
      for (var j = 0; j < nLtrp; j++) {
        if (rpl.ltrpInHeader) {
          r.cond('ltrp_in_header_flag[ ' + i + ' ][ RplsIdx[ ' + i + ' ] ]');
          r.u('poc_lsb_lt[' + i + '][' + j + ']', pocBits);
          r.endBlock();
        }
        var msbPresent = r.flag('delta_poc_msb_cycle_present_flag[' + i + '][' + j + ']');
        if (msbPresent) {
          r.cond('delta_poc_msb_cycle_present_flag[ ' + i + ' ][ ' + j + ' ]');
          r.ue('delta_poc_msb_cycle_lt[' + i + '][' + j + ']');
          r.endBlock();
        }
      }
    }
    if (out) out.rplInfo = st;
    r.depth--;
    return st;
  }

  /** pred_weight_table() — 7.3.8. */
  function readPredWeightTable(r, sps, pps, rplInfo, numRefIdxActive) {
    r.group('pred_weight_table()');
    r.depth++;
    var chroma = (sps.chromaFormatIdc || 0) !== 0;
    var entries = rplInfo ? rplInfo.entries : [0, 0];
    r.ue('luma_log2_weight_denom');
    if (chroma) {
      r.cond('sps_chroma_format_idc != 0');
      r.se('delta_chroma_log2_weight_denom');
      r.endBlock();
    }
    var numL0 = numRefIdxActive ? numRefIdxActive[0] : 0;
    if (pps.wpInfoInPh) {
      r.cond('pps_wp_info_in_ph_flag');
      numL0 = r.ue('num_l0_weights');
      r.endBlock();
    }
    if (numL0 > 32) numL0 = 32;
    var luma0 = [], chroma0 = [], i, j;
    for (i = 0; i < numL0; i++) luma0[i] = r.flag('luma_weight_l0_flag[' + i + ']');
    if (chroma) {
      r.cond('sps_chroma_format_idc != 0');
      for (i = 0; i < numL0; i++) chroma0[i] = r.flag('chroma_weight_l0_flag[' + i + ']');
      r.endBlock();
    }
    for (i = 0; i < numL0; i++) {
      if (luma0[i]) {
        r.cond('luma_weight_l0_flag[ ' + i + ' ]');
        r.se('delta_luma_weight_l0[' + i + ']');
        r.se('luma_offset_l0[' + i + ']');
        r.endBlock();
      }
      if (chroma0[i]) {
        r.cond('chroma_weight_l0_flag[ ' + i + ' ]');
        for (j = 0; j < 2; j++) {
          r.se('delta_chroma_weight_l0[' + i + '][' + j + ']');
          r.se('delta_chroma_offset_l0[' + i + '][' + j + ']');
        }
        r.endBlock();
      }
    }

    var numL1 = pps.weightedBipred ? (numRefIdxActive ? numRefIdxActive[1] : 0) : 0;
    if (pps.weightedBipred && pps.wpInfoInPh && entries[1] > 0) {
      r.cond('pps_weighted_bipred_flag && pps_wp_info_in_ph_flag && ' +
             'num_ref_entries[ 1 ][ RplsIdx[ 1 ] ] > 0');
      numL1 = r.ue('num_l1_weights');
      r.endBlock();
    }
    if (numL1 > 32) numL1 = 32;
    var luma1 = [], chroma1 = [];
    for (i = 0; i < numL1; i++) luma1[i] = r.flag('luma_weight_l1_flag[' + i + ']');
    if (chroma) {
      r.cond('sps_chroma_format_idc != 0');
      for (i = 0; i < numL1; i++) chroma1[i] = r.flag('chroma_weight_l1_flag[' + i + ']');
      r.endBlock();
    }
    for (i = 0; i < numL1; i++) {
      if (luma1[i]) {
        r.cond('luma_weight_l1_flag[ ' + i + ' ]');
        r.se('delta_luma_weight_l1[' + i + ']');
        r.se('luma_offset_l1[' + i + ']');
        r.endBlock();
      }
      if (chroma1[i]) {
        r.cond('chroma_weight_l1_flag[ ' + i + ' ]');
        for (j = 0; j < 2; j++) {
          r.se('delta_chroma_weight_l1[' + i + '][' + j + ']');
          r.se('delta_chroma_offset_l1[' + i + '][' + j + ']');
        }
        r.endBlock();
      }
    }
    r.depth--;
  }

  /* ------------------------------------------------------------ VPS / SPS */

  /** dpb_parameters( MaxSubLayersMinus1, subLayerInfoFlag ) — 7.3.3.3. */
  function readDpbParameters(r, maxSubLayersMinus1, subLayerInfoFlag) {
    r.group('dpb_parameters( MaxSubLayersMinus1 = ' + maxSubLayersMinus1 +
            ', subLayerInfoFlag = ' + (subLayerInfoFlag ? 1 : 0) + ' )');
    r.depth++;
    var start = subLayerInfoFlag ? 0 : maxSubLayersMinus1;
    for (var i = start; i <= maxSubLayersMinus1; i++) {
      r.ue('dpb_max_dec_pic_buffering_minus1[' + i + ']');
      r.ue('dpb_max_num_reorder_pics[' + i + ']');
      r.ue('dpb_max_latency_increase_plus1[' + i + ']');
    }
    r.depth--;
  }

  function parseVPS(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      info.vpsId = r.u('vps_video_parameter_set_id', 4);
      var maxLayersMinus1 = r.u('vps_max_layers_minus1', 6);
      var maxSubLayersMinus1 = r.u('vps_max_sublayers_minus1', 3);
      var maxLayers = maxLayersMinus1 + 1;
      info.maxLayers = maxLayers;
      info.maxSubLayers = maxSubLayersMinus1 + 1;

      var defaultTid = 1;
      if (maxLayersMinus1 > 0 && maxSubLayersMinus1 > 0) {
        r.cond('vps_max_layers_minus1 > 0 && vps_max_sublayers_minus1 > 0');
        defaultTid = r.flag('vps_default_ptl_dpb_hrd_max_tid_flag');
        r.endBlock();
      }
      var allIndependent = 1;
      if (maxLayersMinus1 > 0) {
        r.cond('vps_max_layers_minus1 > 0');
        allIndependent = r.flag('vps_all_independent_layers_flag');
        r.endBlock();
      }
      var layerId = [], indepLayer = [], directRef = [], maxTidRef = [];
      for (var i = 0; i < maxLayers; i++) {
        layerId[i] = r.u('vps_layer_id[' + i + ']', 6);
        indepLayer[i] = 1;
        directRef[i] = [];
        maxTidRef[i] = [];
        if (i > 0 && !allIndependent) {
          r.cond('i > 0 && !vps_all_independent_layers_flag');
          indepLayer[i] = r.flag('vps_independent_layer_flag[' + i + ']');
          if (!indepLayer[i]) {
            r.cond('!vps_independent_layer_flag[ ' + i + ' ]');
            var tidPresent = r.flag('vps_max_tid_ref_present_flag[' + i + ']');
            for (var j = 0; j < i; j++) {
              directRef[i][j] = r.flag('vps_direct_ref_layer_flag[' + i + '][' + j + ']');
              if (directRef[i][j] && tidPresent) {
                r.cond('vps_direct_ref_layer_flag[ ' + i + ' ][ ' + j + ' ] && ' +
                       'vps_max_tid_ref_present_flag[ ' + i + ' ]');
                maxTidRef[i][j] = r.u('vps_max_tid_il_ref_pics_plus1[' + i + '][' + j + ']', 3);
                r.endBlock();
              }
            }
            r.endBlock();
          }
          r.endBlock();
        }
      }

      /* 7.4.3.3 — vps_each_layer_is_an_ols_flag is inferred to 1 only when
       * vps_max_layers_minus1 == 0; otherwise (when not in the bitstream,
       * i.e. vps_all_independent_layers_flag == 0) it is inferred to 0. */
      var eachLayerIsOls = maxLayersMinus1 > 0 ? 0 : 1;
      var olsMode = 4, numOutSetsMinus2 = 0;
      var outputLayerFlag = [];
      var numPtlsMinus1 = 0;
      if (maxLayersMinus1 > 0) {
        r.cond('vps_max_layers_minus1 > 0');
        if (allIndependent) {
          r.cond('vps_all_independent_layers_flag');
          eachLayerIsOls = r.flag('vps_each_layer_is_an_ols_flag');
          r.endBlock();
        }
        if (!eachLayerIsOls) {
          r.cond('!vps_each_layer_is_an_ols_flag');
          if (!allIndependent) {
            r.cond('!vps_all_independent_layers_flag');
            olsMode = r.u('vps_ols_mode_idc', 2);
            r.endBlock();
          } else {
            /* 7.4.3.3 — vps_all_independent_layers_flag == 1 with
             * vps_each_layer_is_an_ols_flag == 0 infers ols_mode_idc = 2. */
            olsMode = 2;
          }
          if (olsMode === 2) {
            r.cond('vps_ols_mode_idc == 2');
            numOutSetsMinus2 = r.u('vps_num_output_layer_sets_minus2', 8);
            for (var oi = 1; oi <= numOutSetsMinus2 + 1; oi++) {
              outputLayerFlag[oi] = [];
              for (j = 0; j <= maxLayersMinus1; j++) {
                outputLayerFlag[oi][j] = r.flag('vps_ols_output_layer_flag[' +
                                                oi + '][' + j + ']');
              }
            }
            r.endBlock();
          }
          r.endBlock();
        }
        numPtlsMinus1 = r.u('vps_num_ptls_minus1', 8);
        r.endBlock();
      }

      /* 7.4.3.3 — TotalNumOlss and NumMultiLayerOlss. */
      var totalOlss;
      if (eachLayerIsOls) totalOlss = maxLayers;
      else if (olsMode === 2) totalOlss = numOutSetsMinus2 + 2;
      else totalOlss = maxLayers;
      var numLayersInOls = [1];
      var numMulti = 0;
      for (i = 1; i < totalOlss; i++) {
        var nLayers;
        if (eachLayerIsOls) {
          nLayers = 1;
        } else if (olsMode === 0 || olsMode === 1) {
          nLayers = i + 1;
        } else {
          var incl = [], cnt = 0, k;
          for (k = 0; k <= maxLayersMinus1; k++) {
            if (outputLayerFlag[i] && outputLayerFlag[i][k]) { incl[k] = 1; cnt++; }
          }
          for (k = 0; k <= maxLayersMinus1; k++) {
            if (outputLayerFlag[i] && outputLayerFlag[i][k]) {
              for (var m = 0; m < k; m++) {
                if (directRef[k][m] && !incl[m]) { incl[m] = 1; cnt++; }
              }
            }
          }
          nLayers = cnt;
        }
        numLayersInOls[i] = nLayers;
        if (nLayers > 1) numMulti++;
      }
      info.totalOlss = totalOlss;
      info.numMultiLayerOlss = numMulti;

      var ptPresent = [], ptlMaxTid = [];
      for (i = 0; i <= numPtlsMinus1; i++) {
        ptPresent[i] = i === 0 ? 1 : 0;
        ptlMaxTid[i] = defaultTid ? maxSubLayersMinus1 : 0;
        if (i > 0) {
          r.cond('i > 0');
          ptPresent[i] = r.flag('vps_pt_present_flag[' + i + ']');
          r.endBlock();
        }
        if (!defaultTid) {
          r.cond('!vps_default_ptl_dpb_hrd_max_tid_flag');
          ptlMaxTid[i] = r.u('vps_ptl_max_tid[' + i + ']', 3);
          r.endBlock();
        }
      }
      while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0) r.flag('vps_ptl_alignment_zero_bit');
      for (i = 0; i <= numPtlsMinus1; i++) {
        parsePTL(r, info, 'general_', ptlMaxTid[i], !!ptPresent[i]);
      }
      if (numPtlsMinus1 > 0 && numPtlsMinus1 + 1 !== totalOlss) {
        r.cond('vps_num_ptls_minus1 > 0 && vps_num_ptls_minus1 + 1 != TotalNumOlss');
        for (i = 0; i < totalOlss && i < 256; i++) r.u('vps_ols_ptl_idx[' + i + ']', 8);
        r.endBlock();
      }

      if (!eachLayerIsOls) {
        r.cond('!vps_each_layer_is_an_ols_flag');
        var vpsNumDpbParams = r.ue('vps_num_dpb_params_minus1') + 1;
        var sublayerDpb = 0;
        if (maxSubLayersMinus1 > 0) {
          r.cond('vps_max_sublayers_minus1 > 0');
          sublayerDpb = r.flag('vps_sublayer_dpb_params_present_flag');
          r.endBlock();
        }
        for (i = 0; i < vpsNumDpbParams && i < 64; i++) {
          var dpbMaxTid = maxSubLayersMinus1;
          if (!defaultTid) {
            r.cond('!vps_default_ptl_dpb_hrd_max_tid_flag');
            dpbMaxTid = r.u('vps_dpb_max_tid[' + i + ']', 3);
            r.endBlock();
          }
          readDpbParameters(r, dpbMaxTid, sublayerDpb);
        }
        for (i = 0; i < numMulti && i < 256; i++) {
          r.ue('vps_ols_dpb_pic_width[' + i + ']');
          r.ue('vps_ols_dpb_pic_height[' + i + ']');
          r.u('vps_ols_dpb_chroma_format[' + i + ']', 2);
          r.ue('vps_ols_dpb_bitdepth_minus8[' + i + ']');
          if (vpsNumDpbParams > 1 && vpsNumDpbParams !== numMulti) {
            r.cond('VpsNumDpbParams > 1 && VpsNumDpbParams != NumMultiLayerOlss');
            r.ue('vps_ols_dpb_params_idx[' + i + ']');
            r.endBlock();
          }
        }
        if (r.flag('vps_timing_hrd_params_present_flag')) {
          r.cond('vps_timing_hrd_params_present_flag');
          var vpsG = readGeneralTimingHrd(r, info);
          var sublayerCpb = 0;
          if (maxSubLayersMinus1 > 0) {
            r.cond('vps_max_sublayers_minus1 > 0');
            sublayerCpb = r.flag('vps_sublayer_cpb_params_present_flag');
            r.endBlock();
          }
          var numOlsTiming = r.ue('vps_num_ols_timing_hrd_params_minus1');
          for (i = 0; i <= numOlsTiming && i < 64; i++) {
            var hrdMaxTid = maxSubLayersMinus1;
            if (!defaultTid) {
              r.cond('!vps_default_ptl_dpb_hrd_max_tid_flag');
              hrdMaxTid = r.u('vps_hrd_max_tid[' + i + ']', 3);
              r.endBlock();
            }
            var firstSub = sublayerCpb ? 0 : hrdMaxTid;
            var olsRes = readOlsTimingHrd(r, vpsG, firstSub, hrdMaxTid);
            if (olsRes.incomplete) break;
          }
          if (numOlsTiming > 0 && numOlsTiming + 1 !== numMulti) {
            r.cond('vps_num_ols_timing_hrd_params_minus1 > 0 && ' +
                   'vps_num_ols_timing_hrd_params_minus1 + 1 != NumMultiLayerOlss');
            for (i = 0; i < numMulti && i < 256; i++) {
              r.ue('vps_ols_timing_hrd_idx[' + i + ']');
            }
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }

      if (r.flag('vps_extension_flag')) {
        r.cond('vps_extension_flag');
        while (r.bitsLeft() > 8) r.flag('vps_extension_data_flag');
        r.endBlock();
      }
      r.trailing('rbsp_trailing_bits()');
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /** sublayer_hrd_parameters( subLayerId ) — 7.3.5.3. */
  function readSublayerHrd(r, subLayerId, cpbCnt, duHrd) {
    r.group('sublayer_hrd_parameters( subLayerId = ' + subLayerId + ' )');
    r.depth++;
    for (var j = 0; j <= cpbCnt; j++) {
      r.ue('bit_rate_value_minus1[' + subLayerId + '][' + j + ']');
      r.ue('cpb_size_value_minus1[' + subLayerId + '][' + j + ']');
      if (duHrd) {
        r.cond('general_du_hrd_params_present_flag');
        r.ue('cpb_size_du_value_minus1[' + subLayerId + '][' + j + ']');
        r.ue('bit_rate_du_value_minus1[' + subLayerId + '][' + j + ']');
        r.endBlock();
      }
      r.flag('cbr_flag[' + subLayerId + '][' + j + ']');
    }
    r.depth--;
  }

  /**
   * general_timing_hrd_parameters() followed by ols_timing_hrd_parameters()
   * (7.3.5.1 and 7.3.5.2). The caller supplies the surrounding if() braces.
   */
  function readGeneralTimingHrd(r, info) {
    r.group('general_timing_hrd_parameters()');
    r.depth++;
    var numUnits = r.u('num_units_in_tick', 32);
    var timeScale = r.u('time_scale', 32);
    if (numUnits > 0) {
      info.fps = timeScale / numUnits;
      r.note(info.fps.toFixed(3) + ' fps');
    }
    var nalHrd = r.flag('general_nal_hrd_params_present_flag');
    var vclHrd = r.flag('general_vcl_hrd_params_present_flag');
    var duHrd = 0, cpbCnt = 0;
    if (nalHrd || vclHrd) {
      r.cond('general_nal_hrd_params_present_flag || ' +
             'general_vcl_hrd_params_present_flag');
      r.flag('general_same_pic_timing_in_all_ols_flag');
      duHrd = r.flag('general_du_hrd_params_present_flag');
      if (duHrd) {
        r.cond('general_du_hrd_params_present_flag');
        r.u('tick_divisor_minus2', 8);
        r.endBlock();
      }
      r.u('bit_rate_scale', 4);
      r.u('cpb_size_scale', 4);
      if (duHrd) {
        r.cond('general_du_hrd_params_present_flag');
        r.u('cpb_size_du_scale', 4);
        r.endBlock();
      }
      cpbCnt = r.ue('hrd_cpb_cnt_minus1');
      r.endBlock();
    }
    info.nalHrd = !!nalHrd;
    info.vclHrd = !!vclHrd;
    info.hrdCpbCnt = cpbCnt;
    r.depth--;
    return { nalHrd: !!nalHrd, vclHrd: !!vclHrd, duHrd: duHrd, cpbCnt: cpbCnt };
  }

  /** ols_timing_hrd_parameters( firstSubLayer, MaxSubLayersVal ) — 7.3.5.2. */
  function readOlsTimingHrd(r, g, first, maxSubLayersMinus1) {
    var nalHrd = g.nalHrd, vclHrd = g.vclHrd;
    var duHrd = g.duHrd, cpbCnt = g.cpbCnt;
    if (cpbCnt > 31) {
      r.note('hrd_cpb_cnt_minus1 = ' + cpbCnt + ' is implausible — OLS HRD syntax omitted');
      return { incomplete: true };
    }
    r.group('ols_timing_hrd_parameters( firstSubLayer = ' + first +
            ', MaxSubLayersVal = ' + maxSubLayersMinus1 + ' )');
    r.depth++;
    for (var i = first; i <= maxSubLayersMinus1; i++) {
      var fpg = r.flag('fixed_pic_rate_general_flag[' + i + ']');
      var fpw = fpg;
      if (!fpg) {
        r.cond('!fixed_pic_rate_general_flag[ ' + i + ' ]');
        fpw = r.flag('fixed_pic_rate_within_cvs_flag[' + i + ']');
        r.endBlock();
      }
      if (fpw) {
        r.cond('fixed_pic_rate_within_cvs_flag[ ' + i + ' ]');
        var dur = r.ue('elemental_duration_in_tc_minus1[' + i + ']');
        r.note('elemental duration = ' + (dur + 1));
        r.endBlock();
      } else if ((nalHrd || vclHrd) && cpbCnt === 0) {
        r.cond('( general_nal_hrd_params_present_flag || ' +
               'general_vcl_hrd_params_present_flag ) && hrd_cpb_cnt_minus1 == 0');
        r.flag('low_delay_hrd_flag[' + i + ']');
        r.endBlock();
      }
      if (nalHrd) {
        r.cond('general_nal_hrd_params_present_flag');
        readSublayerHrd(r, i, cpbCnt, duHrd);
        r.endBlock();
      }
      if (vclHrd) {
        r.cond('general_vcl_hrd_params_present_flag');
        readSublayerHrd(r, i, cpbCnt, duHrd);
        r.endBlock();
      }
    }
    r.depth--;
    return {};
  }

  /** SPS timing wrapper: adds sps_sublayer_cpb_params_present_flag. */
  function readTimingHrdParams(r, info, maxSubLayersMinus1) {
    var g = readGeneralTimingHrd(r, info);
    var subCpb = 0;
    if (maxSubLayersMinus1 > 0) {
      r.cond('sps_max_sublayers_minus1 > 0');
      subCpb = r.flag('sps_sublayer_cpb_params_present_flag');
      r.endBlock();
    }
    var first = subCpb ? 0 : maxSubLayersMinus1;
    return readOlsTimingHrd(r, g, first, maxSubLayersMinus1);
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

      info.subpicPresent = r.flag('sps_subpic_info_present_flag');
      if (info.subpicPresent) {
        r.cond('sps_subpic_info_present_flag');
        parseSubpicInfo(r, info, ctuLog2);
        r.endBlock();
      }

      info.bitDepth = r.ue('sps_bitdepth_minus8') + 8;
      info.bitDepthLuma = info.bitDepth;
      info.bitDepthChroma = info.bitDepth;
      r.note(info.bitDepth + '-bit, ' + (CHROMA_FORMAT[chromaFormat] || ''));
      info.entropySync = r.flag('sps_entropy_coding_sync_enabled_flag');
      info.entryPointsPresent = r.flag('sps_entry_point_offsets_present_flag');

      var pocBits = r.u('sps_log2_max_pic_order_cnt_lsb_minus4', 4) + 4;
      info.log2MaxPocLsb = pocBits;
      info.pocMsbCycle = r.flag('sps_poc_msb_cycle_flag');
      if (info.pocMsbCycle) {
        r.cond('sps_poc_msb_cycle_flag');
        info.pocMsbCycleLen = r.ue('sps_poc_msb_cycle_len_minus1') + 1;
        r.endBlock();
      }

      var extraPhBytes = r.u('sps_num_extra_ph_bytes', 2);
      info.extraPhBits = extraPhBytes * 8;
      for (var i = 0; i < extraPhBytes * 8; i++) r.flag('sps_extra_ph_bit_present_flag[' + i + ']');
      var extraShBytes = r.u('sps_num_extra_sh_bytes', 2);
      info.extraShBits = extraShBytes * 8;
      for (i = 0; i < extraShBytes * 8; i++) r.flag('sps_extra_sh_bit_present_flag[' + i + ']');

      if (ptlPresent) {
        r.cond('sps_ptl_dpb_hrd_params_present_flag');
        var subLayerDpb = 0;
        if (maxSubLayersMinus1 > 0) subLayerDpb = r.flag('sps_sublayer_dpb_params_flag');
        r.group('dpb_parameters( MaxSubLayersMinus1 = ' + maxSubLayersMinus1 +
                ', subLayerInfoFlag = ' + subLayerDpb + ' )');
        r.depth++;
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
      info.partitionConstraintsOverride = r.flag('sps_partition_constraints_override_enabled_flag');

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
        info.qtbttDualTree = r.flag('sps_qtbtt_dual_tree_intra_flag');
        if (info.qtbttDualTree) {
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
      var transformSkip = info.transformSkip = r.flag('sps_transform_skip_enabled_flag');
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
        var jointCbcr = info.jointCbcr = r.flag('sps_joint_cbcr_enabled_flag');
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
        info.ccalf = r.flag('sps_ccalf_enabled_flag');
        r.endBlock();
      }
      info.lmcs = r.flag('sps_lmcs_enabled_flag');
      info.weightedPred = r.flag('sps_weighted_pred_flag');
      info.weightedBipred = r.flag('sps_weighted_bipred_flag');
      var longTerm = r.flag('sps_long_term_ref_pics_flag');
      if (vpsId > 0) {
        r.cond('sps_video_parameter_set_id > 0');
        info.interLayer = r.flag('sps_inter_layer_prediction_enabled_flag');
        r.endBlock();
      }
      info.longTerm = !!longTerm;
      info.pocBits = pocBits;
      info.idrRpl = r.flag('sps_idr_rpl_present_flag');
      var rpl1Same = r.flag('sps_rpl1_same_as_rpl0_flag');
      var numRplLists = rpl1Same ? 1 : 2;
      info.rpls = [[], []];
      info.numRpl = [0, 0];
      if (!rpl1Same) r.cond('!sps_rpl1_same_as_rpl0_flag');
      for (i = 0; i < numRplLists; i++) {
        var listCount = r.ue('sps_num_ref_pic_lists[' + i + ']');
        info.numRpl[i] = listCount;
        for (var li = 0; li < listCount && li < 64; li++) {
          info.rpls[i].push(refPicListStruct(r, i, li, longTerm, pocBits, listCount,
                                             info.interLayer,
                                             info.weightedPred || info.weightedBipred));
        }
      }
      if (!rpl1Same) r.endBlock();
      if (rpl1Same) {
        info.numRpl[1] = info.numRpl[0];
        info.rpls[1] = info.rpls[0];
      }

      r.flag('sps_ref_wraparound_enabled_flag');
      info.temporalMvp = r.flag('sps_temporal_mvp_enabled_flag');
      if (info.temporalMvp) {
        r.cond('sps_temporal_mvp_enabled_flag');
        r.flag('sps_sbtmvp_enabled_flag');
        r.endBlock();
      }
      var amvr = r.flag('sps_amvr_enabled_flag');
      if ((info.bdof = r.flag('sps_bdof_enabled_flag'))) {
        r.cond('sps_bdof_enabled_flag');
        info.bdofControlInPh = r.flag('sps_bdof_control_present_in_ph_flag');
        r.endBlock();
      }
      r.flag('sps_smvd_enabled_flag');
      if ((info.dmvr = r.flag('sps_dmvr_enabled_flag'))) {
        r.cond('sps_dmvr_enabled_flag');
        info.dmvrControlInPh = r.flag('sps_dmvr_control_present_in_ph_flag');
        r.endBlock();
      }
      if ((info.mmvd = r.flag('sps_mmvd_enabled_flag'))) {
        r.cond('sps_mmvd_enabled_flag');
        info.mmvdFullpelOnly = r.flag('sps_mmvd_fullpel_only_enabled_flag');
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
        if ((info.affineProf = r.flag('sps_affine_prof_enabled_flag'))) {
          r.cond('sps_affine_prof_enabled_flag');
          info.profControlInPh = r.flag('sps_prof_control_present_in_ph_flag');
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
      var explicitScaling = info.explicitScaling = r.flag('sps_explicit_scaling_list_enabled_flag');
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
      info.signDataHiding = r.flag('sps_sign_data_hiding_enabled_flag');
      info.virtualBoundariesEnabled = r.flag('sps_virtual_boundaries_enabled_flag');
      if (info.virtualBoundariesEnabled) {
        r.cond('sps_virtual_boundaries_enabled_flag');
        info.virtualBoundariesPresent = r.flag('sps_virtual_boundaries_present_flag');
        if (info.virtualBoundariesPresent) {
          r.cond('sps_virtual_boundaries_present_flag');
          var numVbVert = r.ue('sps_num_ver_virtual_boundaries');
          for (i = 0; i < numVbVert && i < 16; i++) r.ue('sps_virtual_boundary_pos_x_minus1[' + i + ']');
          var numVbHor = r.ue('sps_num_hor_virtual_boundaries');
          for (i = 0; i < numVbHor && i < 16; i++) r.ue('sps_virtual_boundary_pos_y_minus1[' + i + ']');
          r.endBlock();
        }
        r.endBlock();
      }

      if (ptlPresent) {
        if (r.flag('sps_timing_hrd_params_present_flag')) {
          r.cond('sps_ptl_dpb_hrd_params_present_flag');
          r.cond('sps_timing_hrd_params_present_flag');
          var timing = readTimingHrdParams(r, info, maxSubLayersMinus1);
          r.endBlock();
          r.endBlock();
          if (timing.incomplete) {
            info.incomplete = true;
            return { rows: r.rows, info: info };
          }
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
        r.group('vui_payload( payloadSize = ' + vuiPayloadSize + ' )');
        r.depth++;
        var vuiStartBit = r.bitPos();
        parseVUI(r, info, vuiPayloadSize);
        /* 7.3.2.21 — vui_payload() tail, in syntax order:
         *   if( VuiExtensionBitsPresentFlag || more_data_in_payload() ) {
         *     if( payload_extension_present() )
         *       vui_reserved_payload_extension_data u(v)
         *     vui_payload_bit_equal_to_one f(1)
         *     while( !byte_aligned() ) vui_payload_bit_equal_to_zero f(1)
         *   }
         * The extension data ends just before the payload's last 1 bit, so
         * that bit is located by look-ahead. Consuming the tail here keeps
         * sps_extension_flag on the correct bit. */
        var vuiRemaining = vuiPayloadSize * 8 - (r.bitPos() - vuiStartBit);
        if (vuiRemaining > 0 && r.bitsLeft() > 0) {
          r.cond('VuiExtensionBitsPresentFlag || more_data_in_payload()');
          var vuiScan = Math.min(vuiRemaining, r.bitsLeft());
          var vuiMark = r.mark(), vuiLastOne = -1;
          for (var vi = 0; vi < vuiScan; vi++) {
            if (MA.BitReader.prototype.u.call(r, 1)) vuiLastOne = vi;
          }
          r.restore(vuiMark);
          if (vuiLastOne > 0) {
            r.uv('vui_reserved_payload_extension_data', vuiLastOne);
          }
          r.flag('vui_payload_bit_equal_to_one');
          while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0)
            r.flag('vui_payload_bit_equal_to_zero');
          /* Defensive: never leave the reader short of the declared payload
           * size (non-conforming padding), or sps_extension_flag would be
           * read from the wrong bit. */
          var vuiLeft = vuiPayloadSize * 8 - (r.bitPos() - vuiStartBit);
          if (vuiLeft > 0 && r.bitsLeft() > 0) r.skip(Math.min(vuiLeft, r.bitsLeft()));
          r.endBlock();
        }
        r.depth--;
        r.endBlock();
      }

      var ext7 = 0;
      if (r.flag('sps_extension_flag')) {
        r.cond('sps_extension_flag');
        var rangeExt = r.flag('sps_range_extension_flag');
        ext7 = r.u('sps_extension_7bits', 7);
        if (rangeExt) {
          r.cond('sps_range_extension_flag');
          r.group('sps_range_extension()');
          r.depth++;
          info.extendedPrecision = r.flag('sps_extended_precision_flag');
          if (transformSkip) {
            r.cond('sps_transform_skip_enabled_flag');
            info.tsResidualRice = r.flag('sps_ts_residual_coding_rice_present_in_sh_flag');
            r.endBlock();
          }
          r.flag('sps_rrc_rice_extension_flag');
          r.flag('sps_persistent_rice_adaptation_enabled_flag');
          info.reverseLastSig = r.flag('sps_reverse_last_sig_coeff_enabled_flag');
          r.depth--;
          r.endBlock();
        }
        r.endBlock();
      }
      if (ext7) {
        r.cond('sps_extension_7bits');
        while (r.bitsLeft() > 8) r.flag('sps_extension_data_flag');
        r.endBlock();
      }
      r.trailing('rbsp_trailing_bits()');
      info.incomplete = !!r.overrun;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  function parseVUI(r, info, payloadSize) {
    r.group('vui_parameters( payloadSize = ' + (payloadSize == null ? '—' : payloadSize) + ' )');
    r.depth++;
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
      r.note(COLOUR_PRIMARIES[primaries] || 'reserved');
      var transfer = r.u('vui_transfer_characteristics', 8);
      r.note(TRANSFER_CHARACTERISTICS[transfer] || 'reserved');
      var matrix = r.u('vui_matrix_coeffs', 8);
      r.note(MATRIX_COEFFICIENTS[matrix] || 'reserved');
      var fullRange = r.flag('vui_full_range_flag');
      r.note(fullRange ? 'Full range' : 'Narrow / limited range');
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
      if (progressive && !interlaced) {
        r.cond('vui_progressive_source_flag && !vui_interlaced_source_flag');
        r.ue('vui_chroma_sample_loc_type_frame');
        r.endBlock();
      } else {
        r.cond('!vui_progressive_source_flag || vui_interlaced_source_flag');
        r.ue('vui_chroma_sample_loc_type_top_field');
        r.ue('vui_chroma_sample_loc_type_bottom_field');
        r.endBlock();
      }
      r.endBlock();
    }
    r.depth--;
  }

  /* ------------------------------------------------------------------ PPS */

  function parsePPS(rbsp, base, ctx) {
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
      info.outputFlagPresent = r.flag('pps_output_flag_present_flag');
      var noPartition = r.flag('pps_no_pic_partition_flag');
      info.noPicPartition = noPartition;
      info.rectSlice = 0;
      info.numTiles = 1;
      info.numSlicesInSubpic = 1;
      info.rplInfoInPh = 0;
      info.saoInfoInPh = 0;
      info.alfInfoInPh = 0;
      info.wpInfoInPh = 0;
      info.qpDeltaInfoInPh = 0;
      info.dbfInfoInPh = 0;
      info.deblockingOverride = 0;
      info.deblockingDisabled = 0;

      if (r.flag('pps_subpic_id_mapping_present_flag')) {
        r.cond('pps_subpic_id_mapping_present_flag');
        var numSubpicIds = (ctx && ctx.sps && ctx.sps.subpics) || 1;
        if (!noPartition) {
          r.cond('!pps_no_pic_partition_flag');
          numSubpicIds = r.ue('pps_num_subpics_minus1') + 1;
          r.endBlock();
        }
        var subpicIdLen = r.ue('pps_subpic_id_len_minus1') + 1;
        var ppsIds = [];
        for (var si = 0; si < numSubpicIds && si < 64; si++) {
          ppsIds[si] = r.u('pps_subpic_id[' + si + ']', subpicIdLen);
        }
        info.subpicIds = ppsIds;
        r.endBlock();
      }

      if (!noPartition) {
        r.cond('!pps_no_pic_partition_flag');
        var ctuLog2 = r.u('pps_log2_ctu_size_minus5', 2) + 5;
        var ctuSize = 1 << ctuLog2;
        var picWctbs = Math.ceil(info.width / ctuSize) || 1;
        var picHctbs = Math.ceil(info.height / ctuSize) || 1;
        var numExpCols = r.ue('pps_num_exp_tile_columns_minus1') + 1;
        var numExpRows = r.ue('pps_num_exp_tile_rows_minus1') + 1;
        var colW = [], rowH = [], i;
        for (i = 0; i < numExpCols && i < 128; i++) {
          colW[i] = r.ue('pps_tile_column_width_minus1[' + i + ']') + 1;
        }
        for (i = 0; i < numExpRows && i < 128; i++) {
          rowH[i] = r.ue('pps_tile_row_height_minus1[' + i + ']') + 1;
        }
        /* 6.5.1 — remaining columns / rows repeat the last explicit width. */
        var remW = picWctbs, remH = picHctbs;
        for (i = 0; i < colW.length; i++) remW -= colW[i];
        var uniW = colW[colW.length - 1] || 1;
        while (remW >= uniW && colW.length < 256) { colW.push(uniW); remW -= uniW; }
        if (remW > 0) colW.push(remW);
        for (i = 0; i < rowH.length; i++) remH -= rowH[i];
        var uniH = rowH[rowH.length - 1] || 1;
        while (remH >= uniH && rowH.length < 256) { rowH.push(uniH); remH -= uniH; }
        if (remH > 0) rowH.push(remH);
        var numCols = colW.length, numRows = rowH.length;
        var colBd = [0], rowBd = [0];
        for (i = 0; i < numCols; i++) colBd.push(colBd[i] + colW[i]);
        for (i = 0; i < numRows; i++) rowBd.push(rowBd[i] + rowH[i]);
        var numTiles = numCols * numRows;
        var rectSlice = 0, singleSlice = 1;
        if (numTiles > 1) {
          r.cond('NumTilesInPic > 1');
          r.flag('pps_loop_filter_across_tiles_enabled_flag');
          rectSlice = r.flag('pps_rect_slice_flag');
          r.endBlock();
        }
        if (rectSlice) {
          r.cond('pps_rect_slice_flag');
          singleSlice = r.flag('pps_single_slice_per_subpic_flag');
          r.endBlock();
        }
        var slices = [];
        var numSlices = 1;
        if (rectSlice && !singleSlice) {
          r.cond('pps_rect_slice_flag && !pps_single_slice_per_subpic_flag');
          var slicesMinus1 = r.ue('pps_num_slices_in_pic_minus1');
          numSlices = slicesMinus1 + 1;
          var tileIdxDeltaPresent = 0;
          if (slicesMinus1 > 1) {
            r.cond('pps_num_slices_in_pic_minus1 > 1');
            tileIdxDeltaPresent = r.flag('pps_tile_idx_delta_present_flag');
            r.endBlock();
          }
          var tileIdx = 0;
          /* 7.3.2.5 — the signalled-slice loop runs only for
           * i < pps_num_slices_in_pic_minus1; the last slice's tile coverage
           * is inferred from where the loop stopped. */
          for (var si = 0; slicesMinus1 > 0 && si < slicesMinus1 && si < 256; si++) {
            var tileX = tileIdx % numCols;
            var tileY = (tileIdx / numCols) | 0;
            if (tileX >= numCols || tileY >= numRows) break;
            var wTiles = 1, hTiles = 1;
            if (tileX !== numCols - 1) {
              r.cond('SliceTopLeftTileIdx[ i ] % NumTileColumns != NumTileColumns − 1');
              wTiles = r.ue('pps_slice_width_in_tiles_minus1[' + si + ']') + 1;
              r.endBlock();
            }
            if (tileY !== numRows - 1 && (tileIdxDeltaPresent || tileX === 0)) {
              r.cond('SliceTopLeftTileIdx[ i ] / NumTileColumns != NumTileRows − 1 && ' +
                     '( pps_tile_idx_delta_present_flag || ' +
                     'SliceTopLeftTileIdx[ i ] % NumTileColumns == 0 )');
              hTiles = r.ue('pps_slice_height_in_tiles_minus1[' + si + ']') + 1;
              r.endBlock();
            }
            var numSlicesInTile = 1, pushedByTile = false;
            if (wTiles === 1 && hTiles === 1) {
              var numExpSlices = 0;
              if (rowH[tileY] > 1) {
                r.cond('RowHeightVal[ SliceTopLeftTileIdx[ i ] / NumTileColumns ] > 1');
                numExpSlices = r.ue('pps_num_exp_slices_in_tile[' + si + ']');
                r.endBlock();
              }
              if (numExpSlices > 0) {
                r.cond('pps_num_exp_slices_in_tile[ ' + si + ' ] > 0');
                var expHeights = [];
                for (var j = 0; j < numExpSlices && j < 256; j++) {
                  expHeights[j] = r.ue('pps_exp_slice_height_in_ctus_minus1[' + si +
                                       '][' + j + ']') + 1;
                }
                var heights = expHeights.slice();
                var leftH = rowH[tileY];
                for (j = 0; j < heights.length; j++) leftH -= heights[j];
                var uniSlice = heights[heights.length - 1] || 1;
                while (leftH >= uniSlice && heights.length < 512) {
                  heights.push(uniSlice);
                  leftH -= uniSlice;
                }
                if (leftH > 0) heights.push(leftH);
                numSlicesInTile = Math.max(heights.length, 1);
                r.note('NumSlicesInTile[ ' + si + ' ] = ' + numSlicesInTile);
                r.endBlock();
                var yPos = rowBd[tileY] || 0;
                for (j = 0; j < heights.length; j++) {
                  slices.push({
                    topLeftTile: tileIdx, wTiles: 1, hTiles: 1,
                    ctbY0: yPos, ctbY1: yPos + heights[j], ctbs: []
                  });
                  yPos += heights[j];
                }
                pushedByTile = true;
              }
            }
            if (!pushedByTile) {
              slices.push({
                topLeftTile: tileIdx, wTiles: wTiles, hTiles: hTiles, ctbs: []
              });
            }
            /* 6.5.1 — SliceTopLeftTileIdx[ i + 1 ] is derived after every
             * signalled slice (the spec's `if( i < minus1 )` is always true
             * inside the syntax loop), including the one before the inferred
             * final slice. */
            if (tileIdxDeltaPresent) {
              r.cond('pps_tile_idx_delta_present_flag');
              var delta = r.se('pps_tile_idx_delta_val[' + si + ']');
              r.endBlock();
              tileIdx += delta;
            } else {
              tileIdx += wTiles;
              if (tileIdx % numCols === 0) tileIdx += (hTiles - 1) * numCols;
            }
            if (numSlicesInTile > 1) si += numSlicesInTile - 1;
          }
          if (numSlices > 1 && tileIdx < numCols * numRows) {
            var lastX = tileIdx % numCols, lastY = (tileIdx / numCols) | 0;
            slices.push({
              topLeftTile: tileIdx, wTiles: numCols - lastX, hTiles: numRows - lastY,
              ctbs: []
            });
          } else if (numSlices === 1) {
            slices.push({ topLeftTile: 0, wTiles: numCols, hTiles: numRows, ctbs: [] });
          }
          r.endBlock();
          numSlices = slices.length;
        } else {
          if (!rectSlice) {
            for (i = 0; i < numTiles; i++) {
              slices.push({ topLeftTile: i, wTiles: 1, hTiles: 1, ctbs: [] });
            }
            numSlices = numTiles;
          } else {
            slices.push({ topLeftTile: 0, wTiles: numCols, hTiles: numRows, ctbs: [] });
            numSlices = 1;
          }
        }
        if (!rectSlice || singleSlice || numSlices > 1) {
          r.cond('!pps_rect_slice_flag || pps_single_slice_per_subpic_flag || ' +
                 'pps_num_slices_in_pic_minus1 > 0');
          r.flag('pps_loop_filter_across_slices_enabled_flag');
          r.endBlock();
        }
        r.endBlock();
        /* CTU coverage per slice, used by NumEntryPoints in slice_header(). */
        for (si = 0; si < slices.length; si++) {
          var sl = slices[si];
          var sx = sl.topLeftTile % numCols, sy = (sl.topLeftTile / numCols) | 0;
          var x0 = colBd[sx] || 0, x1 = colBd[sx + sl.wTiles] || picWctbs;
          var y0 = sl.ctbY0 != null ? sl.ctbY0 : (rowBd[sy] || 0);
          var y1 = sl.ctbY1 != null ? sl.ctbY1 : (rowBd[sy + sl.hTiles] || picHctbs);
          sl.ctbs = [];
          for (var cy = y0; cy < y1 && sl.ctbs.length < 100000; cy++) {
            for (var cx = x0; cx < x1; cx++) sl.ctbs.push(cy * picWctbs + cx);
          }
        }
        info.tiles = true;
        info.tileColumns = numCols;
        info.tileRows = numRows;
        info.numTiles = numTiles;
        info.rectSlice = !!rectSlice;
        info.numSlices = numSlices;
        info.picWctbs = picWctbs;
        info.picHctbs = picHctbs;
        info.colBd = colBd;
        info.rowBd = rowBd;
        info.slices = slices;
        info.singleSlicePerSubpic = !!singleSlice;
      }
      var subGeo = ctx && ctx.sps && ctx.sps.subpicGeo;
      if (subGeo && subGeo.length > 1) {
        var sPicW = ctx.sps.picWctbs || info.picWctbs || 1;
        if (noPartition || (info.rectSlice && info.singleSlicePerSubpic)) {
          slices = [];
          for (var spi = 0; spi < subGeo.length; spi++) {
            var sg = subGeo[spi];
            var rec = {
              ctbX0: sg.x, ctbX1: sg.x + sg.w, ctbY0: sg.y, ctbY1: sg.y + sg.h,
              ctbs: [], subpic: spi
            };
            for (var yy = rec.ctbY0; yy < rec.ctbY1; yy++) {
              for (var xx = rec.ctbX0; xx < rec.ctbX1; xx++) rec.ctbs.push(yy * sPicW + xx);
            }
            slices.push(rec);
          }
          info.slices = slices;
          info.numSlices = slices.length;
        }
        var numInSub = [], idxForSlice = [];
        for (spi = 0; spi < subGeo.length; spi++) numInSub[spi] = 0;
        for (var sj = 0; sj < slices.length; sj++) {
          var slc = slices[sj];
          var firstAddr = (slc.ctbs && slc.ctbs.length) ? slc.ctbs[0]
            : ((slc.ctbY0 || 0) * sPicW + (slc.ctbX0 || 0));
          var fx = firstAddr % sPicW, fy = Math.floor(firstAddr / sPicW);
          var sIdx = 0;
          for (spi = 0; spi < subGeo.length; spi++) {
            var g2 = subGeo[spi];
            if (fx >= g2.x && fx < g2.x + g2.w && fy >= g2.y && fy < g2.y + g2.h) {
              sIdx = spi;
              break;
            }
          }
          idxForSlice[sj] = sIdx;
          numInSub[sIdx]++;
        }
        var lev = [], acc = 0;
        for (spi = 0; spi < subGeo.length; spi++) {
          lev[spi] = acc;
          acc += numInSub[spi];
        }
        info.subpicIdxForSlice = idxForSlice;
        info.numSlicesInSubpic = numInSub;
        info.subpicLevelSliceIdx = lev;
      } else if (info.slices && info.slices.length) {
        /* One subpicture: NumSlicesInSubpic[0] = NumSlicesInPic. */
        info.numSlicesInSubpic = [info.slices.length];
        info.subpicLevelSliceIdx = [0];
      }
      info.cabacInitPresent = r.flag('pps_cabac_init_present_flag');
      info.defaultActive = [
        r.ue('pps_num_ref_idx_default_active_minus1[0]') + 1,
        r.ue('pps_num_ref_idx_default_active_minus1[1]') + 1
      ];
      info.rpl1IdxPresent = r.flag('pps_rpl1_idx_present_flag');
      info.weightedPred = r.flag('pps_weighted_pred_flag');
      info.weightedBipred = r.flag('pps_weighted_bipred_flag');
      info.refWraparound = r.flag('pps_ref_wraparound_enabled_flag');
      if (info.refWraparound) {
        r.cond('pps_ref_wraparound_enabled_flag');
        r.ue('pps_pic_width_minus_wraparound_offset');
        r.endBlock();
      }
      info.initQp = r.se('pps_init_qp_minus26') + 26;
      info.cuQpDeltaEnabled = r.flag('pps_cu_qp_delta_enabled_flag');
      if (r.flag('pps_chroma_tool_offsets_present_flag')) {
        r.cond('pps_chroma_tool_offsets_present_flag');
        info.chromaToolOffsetsPresent = 1;
        r.se('pps_cb_qp_offset');
        r.se('pps_cr_qp_offset');
        info.jointCbcrQpOffsetPresent = r.flag('pps_joint_cbcr_qp_offset_present_flag');
        if (info.jointCbcrQpOffsetPresent) {
          r.cond('pps_joint_cbcr_qp_offset_present_flag');
          r.se('pps_joint_cbcr_qp_offset_value');
          r.endBlock();
        }
        info.sliceChromaQpOffsetsPresent = r.flag('pps_slice_chroma_qp_offsets_present_flag');
        info.cuChromaQpOffsetListEnabled = r.flag('pps_cu_chroma_qp_offset_list_enabled_flag');
        if (info.cuChromaQpOffsetListEnabled) {
          r.cond('pps_cu_chroma_qp_offset_list_enabled_flag');
          var numQpLists = r.ue('pps_chroma_qp_offset_list_len_minus1') + 1;
          for (i = 0; i < numQpLists && i < 32; i++) {
            r.se('pps_cb_qp_offset_list[' + i + ']');
            r.se('pps_cr_qp_offset_list[' + i + ']');
            if (info.jointCbcrQpOffsetPresent) {
              r.cond('pps_joint_cbcr_qp_offset_present_flag');
              r.se('pps_joint_cbcr_qp_offset_list[' + i + ']');
              r.endBlock();
            }
          }
          r.endBlock();
        }
        r.endBlock();
      }
      info.deblockingControlPresent = r.flag('pps_deblocking_filter_control_present_flag');
      if (info.deblockingControlPresent) {
        r.cond('pps_deblocking_filter_control_present_flag');
        info.deblockingOverride = r.flag('pps_deblocking_filter_override_enabled_flag');
        info.deblockingDisabled = r.flag('pps_deblocking_filter_disabled_flag');
        if (!noPartition && info.deblockingOverride) {
          r.cond('!pps_no_pic_partition_flag && pps_deblocking_filter_override_enabled_flag');
          info.dbfInfoInPh = r.flag('pps_dbf_info_in_ph_flag');
          r.endBlock();
        }
        if (!info.deblockingDisabled) {
          r.cond('!pps_deblocking_filter_disabled_flag');
          r.se('pps_luma_beta_offset_div2');
          r.se('pps_luma_tc_offset_div2');
          if (info.chromaToolOffsetsPresent) {
            r.cond('pps_chroma_tool_offsets_present_flag');
            r.se('pps_cb_beta_offset_div2');
            r.se('pps_cb_tc_offset_div2');
            r.se('pps_cr_beta_offset_div2');
            r.se('pps_cr_tc_offset_div2');
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }
      if (!noPartition) {
        r.cond('!pps_no_pic_partition_flag');
        info.rplInfoInPh = r.flag('pps_rpl_info_in_ph_flag');
        info.saoInfoInPh = r.flag('pps_sao_info_in_ph_flag');
        info.alfInfoInPh = r.flag('pps_alf_info_in_ph_flag');
        if ((info.weightedPred || info.weightedBipred) && info.rplInfoInPh) {
          r.cond('(pps_weighted_pred_flag || pps_weighted_bipred_flag) && pps_rpl_info_in_ph_flag');
          info.wpInfoInPh = r.flag('pps_wp_info_in_ph_flag');
          r.endBlock();
        }
        info.qpDeltaInfoInPh = r.flag('pps_qp_delta_info_in_ph_flag');
        r.endBlock();
      }
      info.pictureHeaderExtensionPresent = r.flag('pps_picture_header_extension_present_flag');
      info.sliceHeaderExtensionPresent = r.flag('pps_slice_header_extension_present_flag');
      if (r.flag('pps_extension_flag')) {
        r.cond('pps_extension_flag');
        while (r.bitsLeft() > 8) r.flag('pps_extension_data_flag');
        r.endBlock();
      }
      r.trailing('rbsp_trailing_bits()');
      info.incomplete = !!r.overrun;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /* -------------------------------------------------- picture header / APS */

  /** alf_data() inside picture_header_structure() / slice_header(). */
  function readAlfData(r, sps, prefix) {
    var chromaFormat = sps.chromaFormatIdc == null ? 1 : sps.chromaFormatIdc;
    r.group('alf_data()');
    r.depth++;
    var n = r.u(prefix + '_num_alf_aps_ids_luma', 3);
    for (var i = 0; i < n && i < 8; i++) {
      r.u(prefix + '_alf_aps_id_luma[' + i + ']', 3);
    }
    var cb = 0, cr = 0;
    if (chromaFormat !== 0) {
      r.cond('sps_chroma_format_idc != 0');
      cb = r.flag(prefix + '_alf_cb_enabled_flag');
      cr = r.flag(prefix + '_alf_cr_enabled_flag');
      r.endBlock();
    }
    if (cb || cr) {
      r.cond(prefix + '_alf_cb_enabled_flag || ' + prefix + '_alf_cr_enabled_flag');
      r.u(prefix + '_alf_aps_id_chroma', 3);
      r.endBlock();
    }
    if (sps.ccalf) {
      r.cond('sps_ccalf_enabled_flag');
      if (r.flag(prefix + '_alf_cc_cb_enabled_flag')) {
        r.cond(prefix + '_alf_cc_cb_enabled_flag');
        r.u(prefix + '_alf_cc_cb_aps_id', 3);
        r.endBlock();
      }
      if (r.flag(prefix + '_alf_cc_cr_enabled_flag')) {
        r.cond(prefix + '_alf_cc_cr_enabled_flag');
        r.u(prefix + '_alf_cc_cr_aps_id', 3);
        r.endBlock();
      }
      r.endBlock();
    }
    r.depth--;
  }

  /** picture_header_structure() — shared by the PH NAL unit and slice_header(). */
  function readPictureHeaderStructure(r, ctx) {
    var sps = (ctx && ctx.sps) || {};
    var pps = (ctx && ctx.pps) || {};
    var chromaFormat = sps.chromaFormatIdc == null ? 1 : sps.chromaFormatIdc;
    var info = {};

    info.gdrOrIrap = r.flag('ph_gdr_or_irap_pic_flag');
    info.nonRef = r.flag('ph_non_ref_pic_flag');
    var gdrPic = 0;
    if (info.gdrOrIrap) {
      r.cond('ph_gdr_or_irap_pic_flag');
      gdrPic = r.flag('ph_gdr_pic_flag');
      r.endBlock();
    }
    info.interSliceAllowed = r.flag('ph_inter_slice_allowed_flag');
    info.intraSliceAllowed = 1;
    if (info.interSliceAllowed) {
      r.cond('ph_inter_slice_allowed_flag');
      info.intraSliceAllowed = r.flag('ph_intra_slice_allowed_flag');
      r.endBlock();
    }
    info.ppsId = r.ue('ph_pic_parameter_set_id');
    var pocBits = sps.log2MaxPocLsb || 8;
    info.pocLsb = r.u('ph_pic_order_cnt_lsb', pocBits);
    if (gdrPic) {
      r.cond('ph_gdr_pic_flag');
      info.recoveryPocCnt = r.ue('ph_recovery_poc_cnt');
      r.endBlock();
    }
    var extraPhBits = sps.extraPhBits || 0;
    if (extraPhBits) {
      r.cond('NumExtraPhBits > 0');
      for (var i = 0; i < extraPhBits; i++) r.flag('ph_extra_bit[' + i + ']');
      r.endBlock();
    }
    if (sps.pocMsbCycle) {
      r.cond('sps_poc_msb_cycle_flag');
      if (r.flag('ph_poc_msb_cycle_present_flag')) {
        r.cond('ph_poc_msb_cycle_present_flag');
        /* 7.4.3.6 — the length of ph_poc_msb_cycle_val is
         * sps_poc_msb_cycle_len_minus1 + 1 bits. */
        r.u('ph_poc_msb_cycle_val', sps.pocMsbCycleLen || pocBits);
        r.endBlock();
      }
      r.endBlock();
    }
    if (sps.alf && pps.alfInfoInPh) {
      r.cond('sps_alf_enabled_flag && pps_alf_info_in_ph_flag');
      info.alfEnabled = r.flag('ph_alf_enabled_flag');
      if (info.alfEnabled) {
        r.cond('ph_alf_enabled_flag');
        readAlfData(r, sps, 'ph');
        r.endBlock();
      }
      r.endBlock();
    }
    if (sps.lmcs) {
      r.cond('sps_lmcs_enabled_flag');
      info.lmcsEnabled = r.flag('ph_lmcs_enabled_flag');
      if (info.lmcsEnabled) {
        r.cond('ph_lmcs_enabled_flag');
        r.u('ph_lmcs_aps_id', 2);
        if (chromaFormat !== 0) {
          r.cond('sps_chroma_format_idc != 0');
          info.chromaResidualScale = r.flag('ph_chroma_residual_scale_flag');
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
    }
    if (sps.explicitScaling) {
      r.cond('sps_explicit_scaling_list_enabled_flag');
      info.explicitScalingListEnabled = r.flag('ph_explicit_scaling_list_enabled_flag');
      if (info.explicitScalingListEnabled) {
        r.cond('ph_explicit_scaling_list_enabled_flag');
        r.u('ph_scaling_list_aps_id', 3);
        r.endBlock();
      }
      r.endBlock();
    }
    if (sps.virtualBoundariesEnabled && !sps.virtualBoundariesPresent) {
      r.cond('sps_virtual_boundaries_enabled_flag && !sps_virtual_boundaries_present_flag');
      if (r.flag('ph_virtual_boundaries_present_flag')) {
        r.cond('ph_virtual_boundaries_present_flag');
        var nv = r.ue('ph_num_ver_virtual_boundaries');
        for (i = 0; i < nv && i < 8; i++) r.ue('ph_virtual_boundary_pos_x_minus1[' + i + ']');
        var nh = r.ue('ph_num_hor_virtual_boundaries');
        for (i = 0; i < nh && i < 8; i++) r.ue('ph_virtual_boundary_pos_y_minus1[' + i + ']');
        r.endBlock();
      }
      r.endBlock();
    }
    if (pps.outputFlagPresent && !info.nonRef) {
      r.cond('pps_output_flag_present_flag && !ph_non_ref_pic_flag');
      r.flag('ph_pic_output_flag');
      r.endBlock();
    }
    if (pps.rplInfoInPh) {
      r.cond('pps_rpl_info_in_ph_flag');
      readRefPicLists(r, sps, pps, info);
      r.endBlock();
    }
    if (sps.partitionConstraintsOverride) {
      r.cond('sps_partition_constraints_override_enabled_flag');
      info.partitionOverride = r.flag('ph_partition_constraints_override_flag');
      r.endBlock();
    }
    if (info.intraSliceAllowed) {
      r.cond('ph_intra_slice_allowed_flag');
      if (info.partitionOverride) {
        r.cond('ph_partition_constraints_override_flag');
        r.ue('ph_log2_diff_min_qt_min_cb_intra_slice_luma');
        var mttIL = r.ue('ph_max_mtt_hierarchy_depth_intra_slice_luma');
        if (mttIL !== 0) {
          r.cond('ph_max_mtt_hierarchy_depth_intra_slice_luma != 0');
          r.ue('ph_log2_diff_max_bt_min_qt_intra_slice_luma');
          r.ue('ph_log2_diff_max_tt_min_qt_intra_slice_luma');
          r.endBlock();
        }
        if (sps.qtbttDualTree) {
          r.cond('sps_qtbtt_dual_tree_intra_flag');
          r.ue('ph_log2_diff_min_qt_min_cb_intra_slice_chroma');
          var mttIC = r.ue('ph_max_mtt_hierarchy_depth_intra_slice_chroma');
          if (mttIC !== 0) {
            r.cond('ph_max_mtt_hierarchy_depth_intra_slice_chroma != 0');
            r.ue('ph_log2_diff_max_bt_min_qt_intra_slice_chroma');
            r.ue('ph_log2_diff_max_tt_min_qt_intra_slice_chroma');
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }
      if (pps.cuQpDeltaEnabled) {
        r.cond('pps_cu_qp_delta_enabled_flag');
        r.ue('ph_cu_qp_delta_subdiv_intra_slice');
        r.endBlock();
      }
      if (pps.cuChromaQpOffsetListEnabled) {
        r.cond('pps_cu_chroma_qp_offset_list_enabled_flag');
        r.ue('ph_cu_chroma_qp_offset_subdiv_intra_slice');
        r.endBlock();
      }
      r.endBlock();
    }
    if (info.interSliceAllowed) {
      r.cond('ph_inter_slice_allowed_flag');
      if (info.partitionOverride) {
        r.cond('ph_partition_constraints_override_flag');
        r.ue('ph_log2_diff_min_qt_min_cb_inter_slice');
        var mttIP = r.ue('ph_max_mtt_hierarchy_depth_inter_slice');
        if (mttIP !== 0) {
          r.cond('ph_max_mtt_hierarchy_depth_inter_slice != 0');
          r.ue('ph_log2_diff_max_bt_min_qt_inter_slice');
          r.ue('ph_log2_diff_max_tt_min_qt_inter_slice');
          r.endBlock();
        }
        r.endBlock();
      }
      if (pps.cuQpDeltaEnabled) {
        r.cond('pps_cu_qp_delta_enabled_flag');
        r.ue('ph_cu_qp_delta_subdiv_inter_slice');
        r.endBlock();
      }
      if (pps.cuChromaQpOffsetListEnabled) {
        r.cond('pps_cu_chroma_qp_offset_list_enabled_flag');
        r.ue('ph_cu_chroma_qp_offset_subdiv_inter_slice');
        r.endBlock();
      }
      if (sps.temporalMvp) {
        r.cond('sps_temporal_mvp_enabled_flag');
        info.temporalMvpEnabled = r.flag('ph_temporal_mvp_enabled_flag');
        if (info.temporalMvpEnabled && pps.rplInfoInPh) {
          r.cond('ph_temporal_mvp_enabled_flag && pps_rpl_info_in_ph_flag');
          var phE0 = info.rplInfo ? info.rplInfo.entries[0] : 0;
          var phE1 = info.rplInfo ? info.rplInfo.entries[1] : 0;
          var fromL0 = 1;
          if (phE1 > 0) {
            r.cond('num_ref_entries[ 1 ][ RplsIdx[ 1 ] ] > 0');
            fromL0 = r.flag('ph_collocated_from_l0_flag');
            r.endBlock();
          }
          if ((fromL0 && phE0 > 1) || (!fromL0 && phE1 > 1)) {
            r.cond('( ph_collocated_from_l0_flag && ' +
                   'num_ref_entries[ 0 ][ RplsIdx[ 0 ] ] > 1 ) || ' +
                   '( !ph_collocated_from_l0_flag && ' +
                   'num_ref_entries[ 1 ][ RplsIdx[ 1 ] ] > 1 )');
            r.ue('ph_collocated_ref_idx');
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }
      if (sps.mmvdFullpelOnly) {
        r.cond('sps_mmvd_fullpel_only_enabled_flag');
        r.flag('ph_mmvd_fullpel_only_flag');
        r.endBlock();
      }
      /* 7.3.2.8 — presenceFlag = 1 when !pps_rpl_info_in_ph_flag, or when
       * pps_rpl_info_in_ph_flag && num_ref_entries[ 1 ][ RplsIdx[ 1 ] ] > 0. */
      var presence = !pps.rplInfoInPh;
      var phE1 = (pps.rplInfoInPh && info.rplInfo) ? info.rplInfo.entries[1] : 0;
      if (pps.rplInfoInPh && phE1 > 0) presence = 1;
      if (presence) {
        r.cond(!pps.rplInfoInPh ? '!pps_rpl_info_in_ph_flag'
             : 'pps_rpl_info_in_ph_flag && num_ref_entries[ 1 ][ RplsIdx[ 1 ] ] > 0');
        r.flag('ph_mvd_l1_zero_flag');
        if (sps.bdofControlInPh) {
          r.cond('sps_bdof_control_present_in_ph_flag');
          r.flag('ph_bdof_disabled_flag');
          r.endBlock();
        }
        if (sps.dmvrControlInPh) {
          r.cond('sps_dmvr_control_present_in_ph_flag');
          r.flag('ph_dmvr_disabled_flag');
          r.endBlock();
        }
        r.endBlock();
      }
      if (sps.profControlInPh) {
        r.cond('sps_prof_control_present_in_ph_flag');
        r.flag('ph_prof_disabled_flag');
        r.endBlock();
      }
      if ((pps.weightedPred || pps.weightedBipred) && pps.wpInfoInPh) {
        r.cond('( pps_weighted_pred_flag || pps_weighted_bipred_flag ) && ' +
               'pps_wp_info_in_ph_flag');
        readPredWeightTable(r, sps, pps, info.rplInfo, null);
        r.endBlock();
      }
      r.endBlock();
    }
    if (pps.qpDeltaInfoInPh) {
      r.cond('pps_qp_delta_info_in_ph_flag');
      r.se('ph_qp_delta');
      r.endBlock();
    }
    if (sps.jointCbcr) {
      r.cond('sps_joint_cbcr_enabled_flag');
      info.jointCbcrSign = r.flag('ph_joint_cbcr_sign_flag');
      r.endBlock();
    }
    if (sps.sao && pps.saoInfoInPh) {
      r.cond('sps_sao_enabled_flag && pps_sao_info_in_ph_flag');
      r.flag('ph_sao_luma_enabled_flag');
      if (chromaFormat !== 0) {
        r.cond('sps_chroma_format_idc != 0');
        r.flag('ph_sao_chroma_enabled_flag');
        r.endBlock();
      }
      r.endBlock();
    }
    if (pps.dbfInfoInPh) {
      r.cond('pps_dbf_info_in_ph_flag');
      if (r.flag('ph_deblocking_params_present_flag')) {
        r.cond('ph_deblocking_params_present_flag');
        var phDisabled = pps.deblockingDisabled;
        if (!pps.deblockingDisabled) {
          r.cond('!pps_deblocking_filter_disabled_flag');
          phDisabled = r.flag('ph_deblocking_filter_disabled_flag');
          r.endBlock();
        }
        if (!phDisabled) {
          r.cond('!ph_deblocking_filter_disabled_flag');
          r.se('ph_luma_beta_offset_div2');
          r.se('ph_luma_tc_offset_div2');
          if (pps.chromaToolOffsetsPresent) {
            r.cond('pps_chroma_tool_offsets_present_flag');
            r.se('ph_cb_beta_offset_div2');
            r.se('ph_cb_tc_offset_div2');
            r.se('ph_cr_beta_offset_div2');
            r.se('ph_cr_tc_offset_div2');
            r.endBlock();
          }
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
    }
    if (pps.pictureHeaderExtensionPresent) {
      r.cond('pps_picture_header_extension_present_flag');
      var extLen = r.ue('ph_extension_length');
      for (i = 0; i < extLen && i < 256; i++) r.u('ph_extension_data_byte[' + i + ']', 8);
      r.endBlock();
    }
    return info;
  }

  function parsePictureHeader(rbsp, base, ctx) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      info = readPictureHeaderStructure(r, ctx || {});
      r.trailing('rbsp_trailing_bits()');
      if (r.overrun) info.incomplete = true;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /** slice_header() — 7.3.7; the slice_data() CABAC payload is not decoded. */
  function parseSliceHeader(rbsp, base, ctx) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      info = readSliceHeader(r, ctx || {});
      if (r.overrun) info.incomplete = true;
      return { rows: r.rows, info: info };
    } catch (e) {
      info.incomplete = true;
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  function readSliceHeader(r, ctx) {
    var sps = ctx.sps || {};
    var pps = ctx.pps || {};
    var nalType = ctx.nalType;
    var chromaFormat = sps.chromaFormatIdc == null ? 1 : sps.chromaFormatIdc;
    var info = {};
    var ph = ctx.ph || {};

    var inlinePh = r.flag('sh_picture_header_in_slice_header_flag');
    if (inlinePh) {
      r.cond('sh_picture_header_in_slice_header_flag');
      ph = readPictureHeaderStructure(r, ctx);
      info.ph = ph;
      r.endBlock();
      if (ph.incomplete) { info.incomplete = true; return info; }
    }
    info.interSliceAllowed = ph.interSliceAllowed;
    info.pocLsb = ph.pocLsb;

    var numSub = sps.subpics || 1;
    var subpicIdx = 0;
    if (sps.subpicPresent) {
      r.cond('sps_subpic_info_present_flag');
      var shSubpicId = r.u('sh_subpic_id', sps.subpicIdLen || 0);
      r.endBlock();
      var ids = (pps.subpicIds && pps.subpicIds.length === numSub) ? pps.subpicIds
              : (sps.subpicIds || []);
      var found = -1;
      for (var qi = 0; qi < ids.length; qi++) {
        if (ids[qi] === shSubpicId) { found = qi; break; }
      }
      subpicIdx = found >= 0 ? found : (shSubpicId < numSub ? shSubpicId : 0);
    }
    var numTiles = pps.numTiles || 1;
    var rect = !!pps.rectSlice;
    var inSub = (pps.numSlicesInSubpic && pps.numSlicesInSubpic[subpicIdx] != null)
              ? pps.numSlicesInSubpic[subpicIdx] : 1;
    var numTilesInSub = numTiles;
    var sliceAddress = 0;
    if ((rect && inSub > 1) || (!rect && numTilesInSub > 1)) {
      r.cond('pps_rect_slice_flag ? NumSlicesInSubpic > 1 : NumTilesInPic > 1');
      var addrBits = Math.max(1, ceilLog2(rect ? inSub : numTilesInSub));
      sliceAddress = r.u('sh_slice_address', addrBits);
      r.endBlock();
    }
    var globalSliceIdx = (rect && pps.subpicLevelSliceIdx &&
                          pps.subpicLevelSliceIdx[subpicIdx] != null)
      ? pps.subpicLevelSliceIdx[subpicIdx] + sliceAddress : sliceAddress;
    var extraShBits = sps.extraShBits || 0;
    for (var i = 0; i < extraShBits; i++) r.flag('sh_extra_bit[' + i + ']');
    if (!rect && numTilesInSub - sliceAddress > 1) {
      r.cond('!pps_rect_slice_flag && NumTilesInPic − sh_slice_address > 1');
      r.ue('sh_num_tiles_in_slice_minus1');
      r.endBlock();
    }
    var sliceType = 2;
    if (ph.interSliceAllowed) {
      r.cond('ph_inter_slice_allowed_flag');
      sliceType = r.ue('sh_slice_type');
      r.endBlock();
    }
    info.sliceTypeIdx = sliceType;
    info.sliceType = ['B', 'P', 'I'][sliceType] || ('type ' + sliceType);
    if (nalType === 7 || nalType === 8 || nalType === 9 || nalType === 10) {
      r.cond('nal_unit_type is IDR_W_RADL / IDR_N_LP / CRA / GDR');
      r.flag('sh_no_output_of_prior_pics_flag');
      r.endBlock();
    }
    if (sps.alf && !pps.alfInfoInPh) {
      r.cond('sps_alf_enabled_flag && !pps_alf_info_in_ph_flag');
      info.alfEnabled = r.flag('sh_alf_enabled_flag');
      if (info.alfEnabled) {
        r.cond('sh_alf_enabled_flag');
        readAlfData(r, sps, 'sh');
        r.endBlock();
      }
      r.endBlock();
    }
    if (ph.lmcsEnabled && !inlinePh) {
      r.cond('ph_lmcs_enabled_flag && !sh_picture_header_in_slice_header_flag');
      r.flag('sh_lmcs_used_flag');
      r.endBlock();
    }
    if (sps.explicitScaling && ph.explicitScalingListEnabled && !inlinePh) {
      r.cond('ph_explicit_scaling_list_enabled_flag && !sh_picture_header_in_slice_header_flag');
      r.flag('sh_explicit_scaling_list_used_flag');
      r.endBlock();
    }
    var rplInfo = (pps.rplInfoInPh && ph.rplInfo) ? ph.rplInfo : null;
    if (!pps.rplInfoInPh && ((nalType !== 7 && nalType !== 8) || sps.idrRpl)) {
      r.cond('!pps_rpl_info_in_ph_flag && ( ( nal_unit_type != IDR_W_RADL && ' +
             'nal_unit_type != IDR_N_LP ) || sps_idr_rpl_present_flag )');
      rplInfo = readRefPicLists(r, sps, pps, info);
      r.endBlock();
    }
    var numEntries = rplInfo ? rplInfo.entries : [0, 0];
    var numRefIdxActive = [0, 0];
    var refOverride = 0;
    var defActive = pps.defaultActive || [1, 1];
    if (sliceType !== 2) {
      if (numEntries[0] > 1 || (sliceType === 0 && numEntries[1] > 1)) {
        r.cond('( sh_slice_type != I && num_ref_entries[ 0 ][ RplsIdx[ 0 ] ] > 1 ) || ' +
               '( sh_slice_type == B && num_ref_entries[ 1 ][ RplsIdx[ 1 ] ] > 1 )');
        refOverride = r.flag('sh_num_ref_idx_active_override_flag');
        if (refOverride) {
          if (numEntries[0] > 1) {
            numRefIdxActive[0] = r.ue('sh_num_ref_idx_active_minus1[0]') + 1;
          }
          if (sliceType === 0 && numEntries[1] > 1) {
            numRefIdxActive[1] = r.ue('sh_num_ref_idx_active_minus1[1]') + 1;
          }
        }
        r.endBlock();
      }
      if (!refOverride) {
        numRefIdxActive[0] = Math.min(numEntries[0], defActive[0]);
        numRefIdxActive[1] = sliceType === 0 ? Math.min(numEntries[1], defActive[1]) : 0;
      }
      r.cond('sh_slice_type != I');
      if (pps.cabacInitPresent) {
        r.cond('pps_cabac_init_present_flag');
        r.flag('sh_cabac_init_flag');
        r.endBlock();
      }
      if (ph.temporalMvpEnabled && !pps.rplInfoInPh) {
        r.cond('ph_temporal_mvp_enabled_flag && !pps_rpl_info_in_ph_flag');
        var fromL0 = 1;
        if (sliceType === 0) fromL0 = r.flag('sh_collocated_from_l0_flag');
        if ((fromL0 && numRefIdxActive[0] > 1) || (!fromL0 && numRefIdxActive[1] > 1)) {
          r.cond('( sh_collocated_from_l0_flag && NumRefIdxActive[ 0 ] > 1 ) || ' +
                 '( !sh_collocated_from_l0_flag && NumRefIdxActive[ 1 ] > 1 )');
          r.ue('sh_collocated_ref_idx');
          r.endBlock();
        }
        r.endBlock();
      }
      if (!pps.wpInfoInPh &&
          ((pps.weightedPred && sliceType === 1) || (pps.weightedBipred && sliceType === 0))) {
        r.cond('!pps_wp_info_in_ph_flag && ( ( pps_weighted_pred_flag && ' +
               'sh_slice_type == P ) || ( pps_weighted_bipred_flag && sh_slice_type == B ) )');
        readPredWeightTable(r, sps, pps, rplInfo, numRefIdxActive);
        r.endBlock();
      }
      r.endBlock();
    }
    if (!pps.qpDeltaInfoInPh) {
      r.cond('!pps_qp_delta_info_in_ph_flag');
      info.qpDelta = r.se('sh_qp_delta');
      r.endBlock();
    }
    if (pps.sliceChromaQpOffsetsPresent) {
      r.cond('pps_slice_chroma_qp_offsets_present_flag');
      r.se('sh_cb_qp_offset');
      r.se('sh_cr_qp_offset');
      if (sps.jointCbcr) {
        r.cond('sps_joint_cbcr_enabled_flag');
        r.se('sh_joint_cbcr_qp_offset');
        r.endBlock();
      }
      r.endBlock();
    }
    if (pps.cuChromaQpOffsetListEnabled) {
      r.cond('pps_cu_chroma_qp_offset_list_enabled_flag');
      r.flag('sh_cu_chroma_qp_offset_enabled_flag');
      r.endBlock();
    }
    if (sps.sao && !pps.saoInfoInPh) {
      r.cond('sps_sao_enabled_flag && !pps_sao_info_in_ph_flag');
      r.flag('sh_sao_luma_used_flag');
      if (chromaFormat !== 0) {
        r.cond('sps_chroma_format_idc != 0');
        r.flag('sh_sao_chroma_used_flag');
        r.endBlock();
      }
      r.endBlock();
    }
    var deblockPresent = 0;
    if (pps.deblockingOverride && !pps.dbfInfoInPh) {
      r.cond('pps_deblocking_filter_override_enabled_flag && !pps_dbf_info_in_ph_flag');
      deblockPresent = r.flag('sh_deblocking_params_present_flag');
      r.endBlock();
    }
    if (deblockPresent) {
      r.cond('sh_deblocking_params_present_flag');
      var deblockDisabled = 0;
      if (!pps.deblockingDisabled) {
        r.cond('!pps_deblocking_filter_disabled_flag');
        deblockDisabled = r.flag('sh_deblocking_filter_disabled_flag');
        r.endBlock();
      }
      if (!deblockDisabled) {
        r.cond('!sh_deblocking_filter_disabled_flag');
        r.se('sh_luma_beta_offset_div2');
        r.se('sh_luma_tc_offset_div2');
        if (pps.chromaToolOffsetsPresent) {
          r.cond('pps_chroma_tool_offsets_present_flag');
          r.se('sh_cb_beta_offset_div2');
          r.se('sh_cb_tc_offset_div2');
          r.se('sh_cr_beta_offset_div2');
          r.se('sh_cr_tc_offset_div2');
          r.endBlock();
        }
        r.endBlock();
      }
      r.endBlock();
    }
    var depUsed = 0;
    if (sps.depQuant) {
      r.cond('sps_dep_quant_enabled_flag');
      depUsed = r.flag('sh_dep_quant_used_flag');
      r.endBlock();
    }
    var signUsed = 0;
    if (sps.signDataHiding && !depUsed) {
      r.cond('sps_sign_data_hiding_enabled_flag && !sh_dep_quant_used_flag');
      signUsed = r.flag('sh_sign_data_hiding_used_flag');
      r.endBlock();
    }
    var tsDisabled = 0;
    if (sps.transformSkip && !depUsed && !signUsed) {
      r.cond('sps_transform_skip_enabled_flag && !sh_dep_quant_used_flag && ' +
             '!sh_sign_data_hiding_used_flag');
      tsDisabled = r.flag('sh_ts_residual_coding_disabled_flag');
      r.endBlock();
    }
    if (!tsDisabled && sps.tsResidualRice) {
      r.cond('!sh_ts_residual_coding_disabled_flag && ' +
             'sps_ts_residual_coding_rice_present_in_sh_flag');
      r.u('sh_ts_residual_coding_rice_idx_minus1', 3);
      r.endBlock();
    }
    if (sps.reverseLastSig) {
      r.cond('sps_reverse_last_sig_coeff_enabled_flag');
      r.flag('sh_reverse_last_sig_coeff_flag');
      r.endBlock();
    }
    if (pps.sliceHeaderExtensionPresent) {
      r.cond('pps_slice_header_extension_present_flag');
      var extLen = r.ue('sh_slice_header_extension_length');
      for (i = 0; i < extLen && i < 256; i++) r.u('sh_slice_header_extension_data_byte[' + i + ']', 8);
      r.endBlock();
    }
    if (sps.entryPointsPresent) {
      var nEP = 0, epKnown = true;
      var picW = pps.picWctbs || 0;
      if (pps.slices && pps.slices[globalSliceIdx | 0]) {
        var epCtbs = pps.slices[globalSliceIdx | 0].ctbs;
        var epCols = pps.colBd, epRowsBd = pps.rowBd;
        var colOf = function (x) {
          var c = 0;
          while (c + 1 < epCols.length && epCols[c + 1] <= x) c++;
          return c;
        };
        var rowOf = function (y) {
          var c = 0;
          while (c + 1 < epRowsBd.length && epRowsBd[c + 1] <= y) c++;
          return c;
        };
        for (i = 1; i < epCtbs.length; i++) {
          var cy = Math.floor(epCtbs[i] / picW), py = Math.floor(epCtbs[i - 1] / picW);
          var cx = epCtbs[i] % picW, px = epCtbs[i - 1] % picW;
          if (colOf(cx) !== colOf(px) || rowOf(cy) !== rowOf(py) ||
              (cy !== py && sps.entropySync)) {
            nEP++;
          }
        }
      } else if (pps.noPicPartition) {
        if (sps.entropySync) {
          var epCtu = sps.ctuSize || 64;
          var epRows = Math.ceil((pps.height || 0) / epCtu) || 1;
          nEP = epRows > 1 ? epRows - 1 : 0;
        }
      } else {
        epKnown = false;
      }
      if (!epKnown) {
        r.cond('sps_entry_point_offsets_present_flag');
        r.note('NumEntryPoints cannot be derived for this sub-picture mapping — ' +
               'the remaining slice header is omitted');
        r.endBlock();
        info.incomplete = true;
        return info;
      }
      /* 7.3.7 — the syntax is gated on NumEntryPoints > 0 (which can be 0
       * even with sps_entry_point_offsets_present_flag = 1), not on the SPS
       * flag itself; sh_entry_offset_len_minus1 is only read then. */
      if (nEP > 0) {
        r.cond('NumEntryPoints > 0');
        var epLen = r.ue('sh_entry_offset_len_minus1') + 1;
        for (i = 0; i < nEP && i < 4096; i++) {
          r.u('sh_entry_point_offset_minus1[' + i + ']', epLen);
        }
        r.note('NumEntryPoints = ' + nEP);
        r.endBlock();
      }
    }
    r.group('byte_alignment()');
    r.depth++;
    r.flag('byte_alignment_bit_equal_to_one');
    while (r.bitPos() % 8 !== 0 && r.bitsLeft() > 0) r.flag('byte_alignment_bit_equal_to_zero');
    r.endBlock();
    var dataBytes = Math.floor(r.bitsLeft() / 8);
    r.group('slice_data()');
    r.note('CABAC slice data, ' + dataBytes + ' bytes (not decoded)');
    return info;
  }


  /** DiagScanOrder for an n×n block (H.266 6.5.2). */
  function diagScanPos(i, n) {
    var d, x;
    for (d = 0; d <= 2 * (n - 1); d++) {
      for (x = Math.min(d, n - 1); x >= Math.max(0, d - (n - 1)); x--) {
        if (i-- === 0) return { x: x, y: d - x };
      }
    }
    return { x: n - 1, y: n - 1 };
  }

  /** alf_data() — ALF_APS coefficient payload (7.3.2.18). */
  function readApsAlfData(r, info) {
    var luma = r.flag('alf_luma_filter_signal_flag');
    var chroma = 0, ccCb = 0, ccCr = 0;
    if (info.chromaPresent) {
      r.cond('aps_chroma_present_flag');
      chroma = r.flag('alf_chroma_filter_signal_flag');
      ccCb = r.flag('alf_cc_cb_filter_signal_flag');
      ccCr = r.flag('alf_cc_cr_filter_signal_flag');
      r.endBlock();
    }
    info.alfLuma = luma;
    info.alfChroma = chroma;
    info.alfCcCb = ccCb;
    info.alfCcCr = ccCr;
    var j, sf;
    if (luma) {
      r.cond('alf_luma_filter_signal_flag');
      var clip = r.flag('alf_luma_clip_flag');
      var n = r.ue('alf_luma_num_filters_signalled_minus1');
      if (n > 0) {
        r.cond('alf_luma_num_filters_signalled_minus1 > 0');
        var v = Math.max(1, ceilLog2(n + 1));
        for (var f = 0; f < 25; f++) r.u('alf_luma_coeff_delta_idx[' + f + ']', v);
        r.endBlock();
      }
      for (sf = 0; sf <= n && sf < 32; sf++) {
        for (j = 0; j < 12; j++) {
          if (r.ue('alf_luma_coeff_abs[' + sf + '][' + j + ']')) {
            r.cond('alf_luma_coeff_abs[ sfIdx ][ j ] > 0');
            r.flag('alf_luma_coeff_sign[' + sf + '][' + j + ']');
            r.endBlock();
          }
        }
      }
      if (clip) {
        r.cond('alf_luma_clip_flag');
        for (sf = 0; sf <= n && sf < 32; sf++) {
          for (j = 0; j < 12; j++) r.u('alf_luma_clip_idx[' + sf + '][' + j + ']', 2);
        }
        r.endBlock();
      }
      r.endBlock();
    }
    if (chroma) {
      r.cond('alf_chroma_filter_signal_flag');
      var cclip = r.flag('alf_chroma_clip_flag');
      var na = r.ue('alf_chroma_num_alt_filters_minus1');
      for (var alt = 0; alt <= na && alt < 8; alt++) {
        for (j = 0; j < 6; j++) {
          if (r.ue('alf_chroma_coeff_abs[' + alt + '][' + j + ']') > 0) {
            r.cond('alf_chroma_coeff_abs[ altIdx ][ j ] > 0');
            r.flag('alf_chroma_coeff_sign[' + alt + '][' + j + ']');
            r.endBlock();
          }
        }
        if (cclip) {
          r.cond('alf_chroma_clip_flag');
          for (j = 0; j < 6; j++) r.u('alf_chroma_clip_idx[' + alt + '][' + j + ']', 2);
          r.endBlock();
        }
      }
      r.endBlock();
    }
    if (ccCb) {
      r.cond('alf_cc_cb_filter_signal_flag');
      var ncb = r.ue('alf_cc_cb_filters_signalled_minus1');
      for (var k = 0; k <= ncb && k < 8; k++) {
        for (j = 0; j < 7; j++) {
          if (r.u('alf_cc_cb_mapped_coeff_abs[' + k + '][' + j + ']', 3)) {
            r.cond('alf_cc_cb_mapped_coeff_abs[ k ][ j ] > 0');
            r.flag('alf_cc_cb_coeff_sign[' + k + '][' + j + ']');
            r.endBlock();
          }
        }
      }
      r.endBlock();
    }
    if (ccCr) {
      r.cond('alf_cc_cr_filter_signal_flag');
      var ncr = r.ue('alf_cc_cr_filters_signalled_minus1');
      for (var m = 0; m <= ncr && m < 8; m++) {
        for (j = 0; j < 7; j++) {
          if (r.u('alf_cc_cr_mapped_coeff_abs[' + m + '][' + j + ']', 3)) {
            r.cond('alf_cc_cr_mapped_coeff_abs[ m ][ j ] > 0');
            r.flag('alf_cc_cr_coeff_sign[' + m + '][' + j + ']');
            r.endBlock();
          }
        }
      }
      r.endBlock();
    }
  }

  /** lmcs_data() — LMCS_APS payload (7.3.2.19). */
  function readApsLmcsData(r, info) {
    var minBin = r.ue('lmcs_min_bin_idx');
    var deltaMax = r.ue('lmcs_delta_max_bin_idx');
    var precMinus1 = r.ue('lmcs_delta_cw_prec_minus1');
    var maxBin = 15 - deltaMax;
    var bits = precMinus1 + 1;
    info.lmcsMinBinIdx = minBin;
    info.lmcsMaxBinIdx = maxBin;
    for (var i = minBin; i <= maxBin && i < 16; i++) {
      if (r.u('lmcs_delta_abs_cw[' + i + ']', bits) > 0) {
        r.cond('lmcs_delta_abs_cw[ i ] > 0');
        r.flag('lmcs_delta_sign_cw_flag[' + i + ']');
        r.endBlock();
      }
    }
    if (info.chromaPresent) {
      r.cond('aps_chroma_present_flag');
      if (r.u('lmcs_delta_abs_crs', 3) > 0) {
        r.cond('lmcs_delta_abs_crs > 0');
        r.flag('lmcs_delta_sign_crs_flag');
        r.endBlock();
      }
      r.endBlock();
    }
  }

  /** scaling_list_data() — SCALING_APS payload (7.3.2.20). */
  function readApsScalingListData(r, info) {
    for (var id = 0; id < 28; id++) {
      var matrixSize = id < 2 ? 2 : (id < 8 ? 4 : 8);
      if (!info.chromaPresent && id % 3 !== 2 && id !== 27) continue;
      r.cond('aps_chroma_present_flag || id % 3 == 2 || id == 27');
      var copy = r.flag('scaling_list_copy_mode_flag[' + id + ']');
      var pred = 0;
      if (!copy) pred = r.flag('scaling_list_pred_mode_flag[' + id + ']');
      if ((copy || pred) && id !== 0 && id !== 2 && id !== 8) {
        r.cond('( scaling_list_copy_mode_flag[ id ] || scaling_list_pred_mode_flag[ id ] ) ' +
               '&& id != 0 && id != 2 && id != 8');
        r.ue('scaling_list_pred_id_delta[' + id + ']');
        r.endBlock();
      }
      if (!copy) {
        if (id > 13) r.se('scaling_list_dc_coef[' + (id - 14) + ']');
        var n2 = matrixSize * matrixSize;
        for (var i = 0; i < n2; i++) {
          var p = diagScanPos(i, matrixSize);
          if (id > 25 && p.x >= 4 && p.y >= 4) continue;
          r.se('scaling_list_delta_coef[' + id + '][' + i + ']');
        }
      }
      r.endBlock();
    }
  }

  function parseAPS(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      var typeVal = r.u('aps_params_type', 3);
      info.apsTypeId = typeVal;
      info.apsType = ['ALF_APS', 'LMCS_APS', 'SCALING_APS'][typeVal] ||
                     ('reserved(' + typeVal + ')');
      r.note(info.apsType);
      info.apsId = r.u('aps_adaptation_parameter_set_id', 5);
      r.note('APS #' + info.apsId);
      info.chromaPresent = r.flag('aps_chroma_present_flag');
      if (typeVal === 0) {
        r.cond('aps_params_type == ALF_APS');
        r.group('alf_data()');
        r.depth++;
        readApsAlfData(r, info);
        r.depth--;
        r.endBlock();
      } else if (typeVal === 1) {
        r.cond('aps_params_type == LMCS_APS');
        r.group('lmcs_data()');
        r.depth++;
        readApsLmcsData(r, info);
        r.depth--;
        r.endBlock();
      } else if (typeVal === 2) {
        r.cond('aps_params_type == SCALING_APS');
        r.group('scaling_list_data()');
        r.depth++;
        readApsScalingListData(r, info);
        r.depth--;
        r.endBlock();
      } else {
        r.cond('aps_params_type == ' + typeVal + ' (reserved)');
        r.note('aps_params_type ' + typeVal + ' is reserved — no body syntax defined');
        r.endBlock();
      }
      if (r.flag('aps_extension_flag')) {
        r.cond('aps_extension_flag');
        while (r.bitsLeft() > 8) r.flag('aps_extension_data_flag');
        r.endBlock();
      }
      r.trailing('rbsp_trailing_bits()');
      if (r.overrun) info.incomplete = true;
      return { rows: r.rows, info: info };
    } catch (e) {
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /** operating_point_information_rbsp() — NAL unit type 12 (7.3.2.2). */
  function parseOPI(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      info.olsInfo = r.flag('opi_ols_info_present_flag');
      info.htidInfo = r.flag('opi_htid_info_present_flag');
      if (info.olsInfo) {
        r.cond('opi_ols_info_present_flag');
        info.olsIdx = r.ue('opi_ols_idx');
        r.endBlock();
      }
      if (info.htidInfo) {
        r.cond('opi_htid_info_present_flag');
        info.htidPlus1 = r.u('opi_htid_plus1', 3);
        r.endBlock();
      }
      if (r.flag('opi_extension_flag')) {
        r.cond('opi_extension_flag');
        while (r.bitsLeft() > 8) r.flag('opi_extension_data_flag');
        r.endBlock();
      }
      r.trailing('rbsp_trailing_bits()');
      if (r.overrun) info.incomplete = true;
      return { rows: r.rows, info: info };
    } catch (e) {
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /** decoding_capability_information_rbsp() — NAL unit type 13 (7.3.2.1). */
  function parseDCI(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      r.u('dci_reserved_zero_4bits', 4);
      var numPtls = r.u('dci_num_ptls_minus1', 4);
      for (var i = 0; i <= numPtls && i < 16; i++) {
        parsePTL(r, {}, 'general_', 0, true);
      }
      if (r.flag('dci_extension_flag')) {
        r.cond('dci_extension_flag');
        while (r.bitsLeft() > 8) r.flag('dci_extension_data_flag');
        r.endBlock();
      }
      r.trailing('rbsp_trailing_bits()');
      if (r.overrun) info.incomplete = true;
      return { rows: r.rows, info: info };
    } catch (e) {
      return { rows: r.rows, info: info, error: String(e && e.message || e) };
    }
  }

  /** filler_data_rbsp() — NAL unit type 25 (7.3.2.13). */
  function parseFiller(rbsp, base) {
    var r = new SR(rbsp, { base: base || 0, epb: false });
    var info = {};
    try {
      var n = 0;
      while (n < rbsp.length && rbsp[n] === 0xff) n++;
      for (var i = 0; i < n && i < 64; i++) r.u('fd_ff_byte[' + i + ']', 8);
      info.fillerBytes = n;
      if (n > 64) r.note(n - 64 + ' additional 0xFF filler bytes not expanded');
      r.trailing('rbsp_trailing_bits()');
      if (r.overrun) info.incomplete = true;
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
          if (nalType === 15) {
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
      if (nalType === 15) return parseSPS(rbsp, absOffset + 2);
      if (nalType === 12) return parseOPI(rbsp, absOffset + 2);
      if (nalType === 13) return parseDCI(rbsp, absOffset + 2);
      if (nalType === 16) return parsePPS(rbsp, absOffset + 2);
      if (nalType === 14) return parseVPS(rbsp, absOffset + 2);
      if (nalType === 19) return parsePictureHeader(rbsp, absOffset + 2);
      if (nalType === 17 || nalType === 18) return parseAPS(rbsp, absOffset + 2);
    } catch (e) { /* fall through */ }
    return null;
  }

  function parseNAL(data, off, end, ctx) {
    if (end - off < 2) return { type: -1, tables: [], info: {} };
    ctx = ctx || makeContext();
    var b0 = data[off], b1 = data[off + 1];
    var forbidden = (b0 >> 7) & 1;
    var reservedZero = (b0 >> 6) & 1;
    var type = (b1 >> 3) & 0x1f;
    var layerId = b0 & 0x3f;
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

    if (type === 15) {
      body = parseSPS(rbsp, base);
      info.kind = 'sps';
      Object.assign(info, body.info);
      tables.push(syn('sps_seq_parameter_set_rbsp()', 'NAL unit type ' + type + ' — ' + nalTypeName(type),
                      headerRows.concat(body.rows)));
    } else if (type === 12) {
      body = parseOPI(rbsp, base);
      info.kind = 'opi';
      Object.assign(info, body.info);
      tables.push(syn('operating_point_information_rbsp()', 'NAL unit type 12 — OPI',
                      headerRows.concat(body.rows)));
    } else if (type === 13) {
      body = parseDCI(rbsp, base);
      info.kind = 'dci';
      Object.assign(info, body.info);
      tables.push(syn('decoding_capability_information_rbsp()', 'NAL unit type 13 — DCI',
                      headerRows.concat(body.rows)));
    } else if (type === 16) {
      body = parsePPS(rbsp, base, ctx);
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
      ctx.ph = body.info;
      tables.push(syn('picture_header_structure()', 'NAL unit type 19 — Picture Header',
                      headerRows.concat(body.rows)));
    } else if (type <= 11) {
      body = parseSliceHeader(rbsp, base, {
        sps: ctx.sps, pps: ctx.pps, ph: ctx.ph, nalType: type
      });
      info.kind = 'slice';
      Object.assign(info, body.info);
      tables.push(syn('slice_header()',
        nalTypeName(type) + (body.info.sliceType ? ' — ' + body.info.sliceType + ' slice' : ''),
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
      r.trailing('rbsp_trailing_bits()');
      tables.push(syn('access_unit_delimiter_rbsp()', 'NAL unit type 20', headerRows.concat(r.rows)));
    } else if (type === 21 || type === 22) {
      info.kind = type === 21 ? 'eos' : 'eob';
      tables.push(syn(type === 21 ? 'end_of_seq_rbsp()' : 'end_of_bitstream_rbsp()',
        'NAL unit type ' + type + ' — ' + nalTypeName(type) + ', empty RBSP',
        headerRows.concat([{
          name: '/* no syntax elements */', syntax: '', bits: 0, value: '',
          note: 'the RBSP of this NAL unit type is empty', offset: base, depth: 0
        }])));
    } else if (type === 25) {
      body = parseFiller(rbsp, base);
      info.kind = 'filler';
      Object.assign(info, body.info);
      tables.push(syn('filler_data_rbsp()', 'NAL unit type 25 — ' + info.fillerBytes + ' filler bytes',
                      headerRows.concat(body.rows)));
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
      if (s.type === 15) {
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
    var irapCount = 0, vclCount = 0;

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
      } else if (res.info.kind === 'ph') {
        ctx.ph = res.info;
      } else if (res.info.kind === 'sei') {
        if (res.info.hdr) info.hdr = MA.hdrSEI.merge(info.hdr, res.info.hdr);
      }

      var typeStr, keyframe = false;
      if (res.type <= 11) {
        vclCount++;
        keyframe = !!res.info.isIrap;
        if (keyframe) irapCount++;
        typeStr = keyframe ? 'I' : (res.info.sliceType || 'P/B');
      } else if (res.type === 23 || res.type === 24) {
        typeStr = 'SEI';
      } else if (res.type === 20) {
        typeStr = 'AUD';
      } else if (res.type === 19) {
        typeStr = 'PH';
      } else if (res.type === 17 || res.type === 18) {
        typeStr = 'APS';
      } else if (res.type === 15) {
        typeStr = 'SPS';
      } else if (res.type === 16) {
        typeStr = 'PPS';
      } else if (res.type === 14) {
        typeStr = 'VPS';
      } else if (res.type === 13) {
        typeStr = 'DCI';
      } else if (res.type === 12) {
        typeStr = 'OPI';
      } else if (res.type === 21) {
        typeStr = 'EOS';
      } else if (res.type === 22) {
        typeStr = 'EOB';
      } else if (res.type === 25) {
        typeStr = 'filler';
      } else {
        typeStr = 'NAL';
      }

      frames.push({
        index: frames.length,
        type: typeStr,
        keyframe: keyframe,
        codec: 'h266',
        offset: u.sc, size: u.len,
        nalType: res.type,
        nalName: nalTypeName(res.type),
        layerId: res.info.layerId,
        temporalId: res.info.temporalId,
        pocLsb: res.info.pocLsb,
        frameNum: i,
        syntax: { codec: 'h266', kind: 'annexb', base: u.sc, offset: u.sc, size: u.len,
                  _cached: res.tables }
      });
    }
    info.irapCount = irapCount;
    info.vclCount = vclCount;
    var track = {
      id: 1, type: 'video', codec: 'h266', codecName: 'H.266 / VVC',
      profile: info.profile, level: info.level,
      width: info.width, height: info.height, fps: info.fps,
      sampleCount: vclCount,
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
