/* ============================================================================
 * MediaAnalyzer — parsers/mp4.js
 *
 * ISO Base Media File Format (ISO/IEC 14496-12) — MP4, MOV, M4A, 3GP, and the
 * HEIF/AVIF still-image brands.
 *
 * Covers both layouts:
 *   - progressive  : moov/trak/mdia/minf/stbl sample tables
 *   - fragmented   : moov/mvex + a chain of moof/traf/trun runs (DASH, CMAF,
 *                    HLS-fMP4, and anything written by a modern packager)
 *
 * A previous implementation only named the fragment boxes and therefore
 * reported zero frames for every fMP4 file; the fragment path here builds
 * real samples from tfhd/tfdt/trun plus the trex defaults.
 *
 * Field offsets recorded on structure nodes are ABSOLUTE file offsets, because
 * the UI turns every field with a non-zero size into a jump-to-hex link.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});

  var MAX_FIELD_ROWS = 32;       // repeated rows shown per table in the tree
  var MAX_FRAMES = 60000;        // expanded sample cap
  var MAX_BOX_DEPTH = 32;
  var MAX_BOXES = 200000;

  /* ------------------------------------------------------------------ names */

  var BOX_NAMES = {
    ftyp: 'File Type Box', styp: 'Segment Type Box', moov: 'Movie Box',
    mdat: 'Media Data Box', free: 'Free Space Box', skip: 'Skip Box',
    wide: 'Wide Box', pnot: 'Preview Container', junk: 'Junk Box',
    uuid: 'User Extension Box', pdin: 'Progressive Download Information Box',
    prft: 'Producer Reference Time Box', emsg: 'Event Message Box',
    otyp: 'Original File Type Box', etyp: 'Extended Type Box', tyco: 'Type Combination Box',
    imda: 'Identified Media Data Box', meco: 'Additional Metadata Container Box',
    mere: 'Meta Box Relation Box', '!mov': 'Compressed Movie Box',
    '!mof': 'Compressed Movie Fragment Box', '!six': 'Compressed Segment Index Box',
    '!ssx': 'Compressed Sub-Segment Index Box',
    mvhd: 'Movie Header Box', trak: 'Track Box', tkhd: 'Track Header Box',
    ttyp: 'Track Type Box', trgr: 'Track Group Box',
    edts: 'Edit Box', elst: 'Edit List Box', mdia: 'Media Box',
    mdhd: 'Media Header Box', hdlr: 'Handler Reference Box', elng: 'Extended Language Box',
    minf: 'Media Information Box', dinf: 'Data Information Box',
    dref: 'Data Reference Box', 'url ': 'Data Entry URL Box', 'urn ': 'Data Entry URN Box',
    imdt: 'Identified Media Data Entry Box', snim: 'Sequence Number Data Entry Box',
    stbl: 'Sample Table Box', stsd: 'Sample Description Box',
    stts: 'Decoding Time to Sample Box', ctts: 'Composition Time to Sample Box',
    stsc: 'Sample To Chunk Box', stsz: 'Sample Size Box', stz2: 'Compact Sample Size Box',
    stco: 'Chunk Offset Box', co64: 'Chunk Large Offset Box',
    stss: 'Sync Sample Box', stsh: 'Shadow Sync Sample Box',
    sdtp: 'Independent and Disposable Samples Box', sgpd: 'Sample Group Description Box',
    sbgp: 'Sample to Group Box', csgp: 'Compact Sample to Group Box',
    cslg: 'Composition to Decode Box', subs: 'Sub-Sample Information Box',
    padb: 'Padding Bits Box', stdp: 'Degradation Priority Box', stsl: 'Sample Scale Box',
    sdep: 'Sample Dependency Box',
    // MPEG-4 systems / ISMA / CENC / QuickTime
    iods: 'Object Descriptor Box', mp4s: 'MPEG-4 Systems Sample Entry',
    tenc: 'Track Encryption Box', senc: 'Sample Encryption Box',
    iKMS: 'ISMA KMS Box', iSFM: 'ISMA Selective Encryption Box', iSLT: 'ISMA Salt Box',
    'rtp ': 'RTP Hint Sample Entry', srtp: 'SRTP Hint Sample Entry',
    rrtp: 'Received RTP Hint Sample Entry', rsrp: 'Received SRTP Hint Sample Entry',
    rtcp: 'RTCP Hint Sample Entry', stcp: 'SRTCP Hint Sample Entry',
    'fdp ': 'File Delivery Hint Sample Entry',
    tssy: 'Time Stamp Synchrony Box',
    ftab: 'Font Table Box', txtC: 'Text Configuration Box', name: 'Name Box',
    stvi: 'Stereo Video Box', strk: 'Sub-Track Box', stri: 'Sub-Track Information Box',
    stsg: 'Sub-Track Sample Group Box',
    tapt: 'Track Aperture Box', clef: 'Clean Aperture Dimensions Box',
    prof: 'Production Aperture Dimensions Box', enof: 'Encoded Pixels Dimensions Box',
    resv: 'Restricted Video Sample Entry', cvar: 'Cueing Variant Sample Entry',
    segr: 'FD Session Group Box', gitn: 'Group ID to Name Box',
    fpar: 'File Partition Box', fecr: 'FEC Reservoir Box', fire: 'File Reservoir Box',
    avcC: 'AVC Decoder Configuration Record', hvcC: 'HEVC Decoder Configuration Record',
    vvcC: 'VVC Decoder Configuration Record', av1C: 'AV1 Codec Configuration Box',
    vpcC: 'VP Codec Configuration Box', dvcC: 'Dolby Vision Configuration Box',
    esds: 'Elementary Stream Descriptor Box', btrt: 'Bit Rate Box',
    pasp: 'Pixel Aspect Ratio Box', clap: 'Clean Aperture Box',
    colr: 'Colour Information Box', mdcv: 'Mastering Display Colour Volume Box',
    clli: 'Content Light Level Box', smdm: 'SMPTE 2086 Mastering Display Box',
    auxi: 'Auxiliary Type Information Box', srat: 'Sampling Rate Box',
    ccst: 'Coding Constraints Box', chnl: 'Channel Layout Box', dmix: 'Downmix Instructions Box',
    vttC: 'WebVTT Configuration Box', vlab: 'WebVTT Source Label Box', 'uri ': 'URI Box',
    udta: 'User Data Box', meta: 'Metadata Box', ilst: 'Metadata Item List',
    cmov: 'Compressed Movie Box', dcom: 'Data Compression Box', cmvd: 'Compressed Movie Data Box',
    'xml ': 'XML Container Box', bxml: 'Binary XML Container Box',
    fiin: 'FD Item Information Box', paen: 'Partition Entry Box',
    vmhd: 'Video Media Header Box', smhd: 'Sound Media Header Box',
    gmhd: 'Base Media Information Header Box', gmin: 'Base Media Info Box',
    text: 'Text Media Information Box',
    hmhd: 'Hint Media Header Box', nmhd: 'Null Media Header Box', sthd: 'Subtitle Media Header Box',
    hinf: 'Hint Statistics Box', hnti: 'Hint Information Box', ludt: 'Loudness Box',
    kind: 'Track Kind Box', tsel: 'Track Selection Box', strd: 'Sub-Track Definition Box',
    trpy: 'Total Bytes Box', nump: 'Total Packets Box', npck: 'Total Packets Box',
    tpyl: 'Total Payload Bytes Box', totl: 'Total Bytes Box', dimm: 'Immediate Mode Bytes Box',
    dmed: 'Media Bytes Box', drep: 'Repeated Packet Bytes Box', tmin: 'Minimum Transmission Time Box',
    tmax: 'Maximum Transmission Time Box', pmax: 'Largest Packet Size Box',
    dmax: 'Longest Packet Duration Box', maxr: 'Maximum Data Rate Box',
    payt: 'Payload ID Box', tims: 'Timescale Entry Box', tsro: 'Time Offset Box',
    snro: 'Sequence Number Offset Box', rssr: 'Received SSRC Box', 'sdp ': 'SDP Text Box',
    auth: 'Author Box', gnre: 'Genre Box', dscp: 'Description Box',
    perf: 'Performer Box', albm: 'Album Box',
    keys: 'Metadata Item Keys Box', data: 'Metadata Item Data Box',
    hdlr2: 'Handler Box', moof: 'Movie Fragment Box', mfhd: 'Movie Fragment Header Box',
    traf: 'Track Fragment Box', tfhd: 'Track Fragment Header Box',
    tfdt: 'Track Fragment Decode Time Box', trun: 'Track Fragment Run Box',
    mvex: 'Movie Extends Box', mehd: 'Movie Extends Header Box',
    trex: 'Track Extends Box', trep: 'Track Extension Properties Box',
    leva: 'Level Assignment Box', assp: 'Alternative Startup Sequence Properties Box',
    sidx: 'Segment Index Box', ssix: 'Sub-Segment Index Box',
    saiz: 'Sample Auxiliary Information Sizes Box', saio: 'Sample Auxiliary Information Offsets Box',
    sinf: 'Protection Scheme Information Box', schm: 'Scheme Type Box',
    schi: 'Scheme Information Box', frma: 'Original Format Box',
    enca: 'Encrypted Audio Sample Entry', encv: 'Encrypted Visual Sample Entry',
    pssh: 'Protection System Specific Header', cprt: 'Copyright Box',
    mfra: 'Movie Fragment Random Access Box', tfra: 'Track Fragment Random Access Box',
    mfro: 'Movie Fragment Random Access Offset Box', tref: 'Track Reference Box',
    // HEIF / AVIF item-based layout
    pitm: 'Primary Item Box', iloc: 'Item Location Box', iinf: 'Item Information Box',
    infe: 'Item Information Entry', iprp: 'Item Properties Box',
    ipco: 'Item Property Container', ipma: 'Item Property Association',
    ispe: 'Image Spatial Extents', irot: 'Image Rotation', pixi: 'Pixel Information',
    imir: 'Image Mirror', auxC: 'Auxiliary Type Property',
    tols: 'Target Output Layer Set Property', oinf: 'Operating Points Information Property',
    lsel: 'Layer Selection Property', lhvC: 'Layered HEVC Decoder Configuration Box',
    iref: 'Item Reference Box', idat: 'Item Data Box', grpl: 'Group List Box',
    thmb: 'Thumbnail Reference', thum: 'Thumbnail Reference (deprecated)',
    cdsc: 'Describes Reference', auxl: 'Auxiliary Image Reference',
    dimg: 'Derived Image Reference', base: 'Base Image Reference',
    // QuickTime
    cmov: 'Compressed Movie Box', 'clip': 'Clipping Region Box', matt: 'Matte Box',
    'rmra': 'Reference Movie Array', 'rmda': 'Reference Movie Descriptor'
  };

  /** Boxes whose payload is a list of child boxes. */
  var CONTAINERS = {
    moov: 1, trak: 1, edts: 1, mdia: 1, minf: 1, gmhd: 1, dinf: 1, stbl: 1, udta: 1,
    moof: 1, traf: 1, mvex: 1, mfra: 1, sinf: 1, schi: 1, iprp: 1, ipco: 1,
    iref: 1, grpl: 1, rmra: 1, rmda: 1, ilst: 1, strk: 1, tapt: 1,
    tref: 1, trgr: 1, meco: 1, etyp: 1, hinf: 1, hnti: 1, ludt: 1,
    rinf: 1, paen: 1
    // `fiin` and `strd` prepend a 16-bit entry_count, so walkBoxes handles
    // them separately; `stri` is a FullBox leaf despite the "container" name.
  };

  /** Sample entries whose payload ends with the box chain (hint track). */
  var HINT_ENTRIES = {
    'rtp ': 1, srtp: 1, rrtp: 1, rsrp: 1, rtcp: 1, stcp: 1, 'fdp ': 1
  };

  /** FullBoxes whose payload is a list of child boxes (a 4-byte header first). */
  var FULLBOX_CONTAINERS = { meta: 1, ipro: 1, iref: 1 };

  var VISUAL_ENTRIES = {
    avc1: 1, avc2: 1, avc3: 1, avc4: 1, hvc1: 1, hev1: 1, hvc2: 1, hev2: 1,
    vvc1: 1, vvi1: 1, av01: 1, av1x: 1, vp08: 1, vp09: 1, mp4v: 1, s263: 1, h263: 1,
    encv: 1, mjpg: 1, jpeg: 1, png: 1, 'dvav': 1, 'dva1': 1, 'dvhe': 1, 'dvh1': 1,
    resv: 1, j420: 1
  };
  var AUDIO_ENTRIES = {
    mp4a: 1, 'ac-3': 1, 'ec-3': 1, 'ac-4': 1, Opus: 1, fLaC: 1, alac: 1,
    'dtsc': 1, 'dtsh': 1, 'dtsl': 1, 'dtse': 1, enca: 1,
    samr: 1, sawb: 1, sevc: 1, sqcp: 1, 'twos': 1, 'sowt': 1, 'lpcm': 1, agsm: 1
  };
  var SUBTITLE_ENTRIES = { text: 1, tx3g: 1, wvtt: 1, stpp: 1, 'c608': 1, 'c708': 1 };
  var IMAGE_ENTRIES = { avif: 1, heic: 1, heix: 1, mif1: 1, msf1: 1, grid: 1, iovl: 1 };

  /**
   * HEIF item types that carry (or derive) a decodable picture. Coded items
   * reuse the sample-entry fourccs ('hvc1', 'av01', 'jpeg', …), derived items
   * have their own types ('grid', 'iovl').
   */
  var IMAGE_ITEM_TYPES = {
    heic: 1, heix: 1, mif1: 1, msf1: 1, avif: 1, avis: 1,
    hvc1: 1, hev1: 1, avc1: 1, av01: 1, jpeg: 1, png: 1, grid: 1, iovl: 1
  };
  var ITEM_ROLE_NAME = {
    thmb: 'thumbnail', thum: 'thumbnail', auxl: 'auxiliary',
    dimg: 'derived', cdsc: 'described', base: 'base'
  };

  /** ftyp brands that identify a HEIF/HEIC still image. */
  var HEIF_BRANDS = { heic: 1, heix: 1, hevc: 1, hevx: 1, mif1: 1, msf1: 1, avif: 1, avis: 1 };

  /** colr 'nclx' index → display names (ITU-T H.273 / ISO 23091-2). */
  var COLOUR_PRIMARIES = {
    0: 'reserved', 1: 'BT.709', 2: 'Unspecified', 3: 'reserved',
    4: 'BT.470 System M', 5: 'BT.470 System B/G', 6: 'SMPTE 170M (BT.601 525)',
    7: 'SMPTE 240M', 8: 'Generic film', 9: 'BT.2020', 10: 'XYZ (SMPTE ST 428-1)',
    11: 'SMPTE RP 431-2 (DCI-P3)', 12: 'SMPTE EG 432-1 (Display P3)',
    22: 'EBU Tech. 3213-E'
  };
  var COLOUR_TRANSFER = {
    0: 'reserved', 1: 'BT.709', 2: 'Unspecified', 3: 'reserved',
    4: 'BT.470 System M (gamma 2.2)', 5: 'BT.470 System B/G (gamma 2.8)',
    6: 'SMPTE 170M (BT.601)', 7: 'SMPTE 240M', 8: 'Linear',
    9: 'Logarithmic (100:1)', 10: 'Logarithmic (316.227:1)',
    11: 'IEC 61966-2-4', 12: 'BT.1361 extended colour gamut',
    13: 'IEC 61966-2-1 (sRGB)', 14: 'BT.2020 (10-bit)',
    15: 'BT.2020 (12-bit)', 16: 'SMPTE ST 2084 (PQ, HDR)',
    17: 'SMPTE ST 428-1', 18: 'ARIB STD-B67 (HLG, HDR)'
  };
  var COLOUR_MATRIX = {
    0: 'Identity (RGB/GBR)', 1: 'BT.709', 2: 'Unspecified', 3: 'reserved',
    4: 'FCC (US 73)', 5: 'BT.470 System B/G', 6: 'SMPTE 170M (BT.601)',
    7: 'SMPTE 240M', 8: 'YCgCo', 9: 'BT.2020 non-constant luminance',
    10: 'BT.2020 constant luminance', 11: 'SMPTE ST 2085 (Y\'D\'zD\'x)',
    12: 'Chromaticity-derived non-constant', 13: 'Chromaticity-derived constant',
    14: 'ICtCp'
  };

  /** "value — meaning" for a coded enum, falling back to the bare value. */
  function enumText(map, value) {
    var name = map[value];
    return value + (name ? ' — ' + name : '');
  }

  var CODEC_NAME = {
    avc1: 'H.264 / AVC', avc2: 'H.264 / AVC', avc3: 'H.264 / AVC (in-band SPS/PPS)',
    avc4: 'H.264 / AVC (in-band SPS/PPS)', hvc1: 'H.265 / HEVC', hev1: 'H.265 / HEVC (in-band parameter sets)',
    hvc2: 'H.265 / HEVC (layered)', hev2: 'H.265 / HEVC (layered)',
    vvc1: 'H.266 / VVC', vvi1: 'H.266 / VVC (in-band parameter sets)',
    av01: 'AV1', av1x: 'AV1', vp08: 'VP8', vp09: 'VP9', mp4v: 'MPEG-4 Visual',
    s263: 'H.263', h263: 'H.263', mp4a: 'AAC (MPEG-4 Audio)', 'ac-3': 'AC-3 (Dolby Digital)',
    'ec-3': 'E-AC-3 (Dolby Digital Plus)', 'ac-4': 'AC-4', Opus: 'Opus', fLaC: 'FLAC',
    alac: 'Apple Lossless', dtsc: 'DTS', dtsh: 'DTS-HD', dtsl: 'DTS-HD Master',
    dtse: 'DTS Express', samr: 'AMR-NB', sawb: 'AMR-WB', twos: 'PCM (big endian)',
    sowt: 'PCM (little endian)', lpcm: 'PCM', text: 'QuickTime Text',
    tx3g: '3GPP Timed Text', wvtt: 'WebVTT', stpp: 'TTML', c608: 'CEA-608',
    c708: 'CEA-708', encv: 'Encrypted video', enca: 'Encrypted audio',
    avif: 'AVIF image', heic: 'HEIF image', heix: 'HEIF image', mif1: 'HEIF image'
  };

  /** fourcc -> [codecId, display name, kind] for track construction. */
  var CODEC_MAP = {
    avc1: ['h264', 'video'], avc2: ['h264', 'video'], avc3: ['h264', 'video'], avc4: ['h264', 'video'],
    hvc1: ['h265', 'video'], hev1: ['h265', 'video'], hvc2: ['h265', 'video'], hev2: ['h265', 'video'],
    vvc1: ['h266', 'video'], vvi1: ['h266', 'video'],
    av01: ['av1', 'video'], av1x: ['av1', 'video'],
    vp08: ['vp8', 'video'], vp09: ['vp9', 'video'],
    mp4v: ['mpeg4', 'video'],
    s263: ['h263', 'video'], h263: ['h263', 'video'],
    mp4a: ['aac', 'audio'], Opus: ['opus', 'audio'], fLaC: ['flac', 'audio'],
    'ac-3': [null, 'audio'], 'ec-3': [null, 'audio'], alac: [null, 'audio'],
    dtsc: ['dts', 'audio'], dtsh: ['dts', 'audio'], dtsl: ['dts', 'audio'],
    dtse: ['dts', 'audio'],
    twos: [null, 'audio'], sowt: [null, 'audio'], lpcm: [null, 'audio']
  };

  var HANDLER_TYPE = {
    vide: 'video', soun: 'audio', subt: 'subtitle', text: 'subtitle',
    sbtl: 'subtitle', clcp: 'subtitle', meta: 'metadata', hint: 'hint',
    pict: 'image', auxv: 'video', tmcd: 'timecode'
  };

  var META_KEYS = {
    '©nam': 'title', '©ART': 'artist', '©alb': 'album',
    '©day': 'date', '©cmt': 'comment', '©gen': 'genre',
    '©wrt': 'composer', '©too': 'encoder', '©mak': 'make',
    '©mod': 'model', '©swr': 'software', '©cpy': 'copyright',
    '©des': 'description', '©dir': 'director', '©st3': 'subtitle',
    'covr': 'cover art', 'trkn': 'track number', 'disk': 'disc number',
    'desc': 'description', 'ldes': 'long description', 'titl': 'title',
    'auth': 'author', 'gnre': 'genre', 'perf': 'performer', 'albm': 'album',
    'yrrc': 'year', 'cprt': 'copyright', 'name': 'name'
  };

  /** Well-known iTunes metadata data-box type indicators. */
  var DATA_TYPES = {
    0: 'binary', 1: 'UTF-8', 2: 'UTF-16', 3: 'S/JIS', 4: 'UTF-8 sort',
    5: 'UTF-16 sort', 12: 'BMP', 13: 'JPEG', 14: 'PNG', 21: 'signed int',
    22: 'unsigned int', 23: 'float32', 24: 'float64', 27: 'BMP'
  };

  /** meta handler_type → the metadata system it selects. */
  var META_HANDLERS = {
    mdir: 'iTunes-style metadata (ilst)',
    mdta: 'keyed metadata (keys + ilst)',
    pict: 'image collection (HEIF/AVIF)',
    odsm: 'MPEG-4 object descriptors',
    sdsm: 'MPEG-4 scene description',
    'id3 ': 'ID3 tag payload',
    m7rm: 'legacy QuickTime metadata'
  };

  /* ================================================================ helpers */

  function addMeta(P, key, value) {
    if (value == null || value === '') return;
    if (P.metaSeen[key]) return;                 // first occurrence wins
    P.metaSeen[key] = 1;
    P.metadata.push({ key: key, value: String(value) });
  }

  function readUtf8(data, start, end) {
    var stop = start;
    while (stop < end && data[stop] !== 0) stop++;
    try { return new TextDecoder('utf-8').decode(data.subarray(start, stop)); }
    catch (e) {
      var s = '';
      for (var i = start; i < stop; i++) s += String.fromCharCode(data[i]);
      return s;
    }
  }

  /** ISO-639-2/T packed language: three 5-bit letters offset by 0x60. */
  function packedLanguage(v) {
    return String.fromCharCode(0x60 + ((v >> 10) & 0x1f),
                               0x60 + ((v >> 5) & 0x1f),
                               0x60 + (v & 0x1f));
  }

  /**
   * A null-terminated 3GPP asset string (TS 26.244 §8.2). A leading UTF-16
   * BOM selects UTF-16; otherwise the bytes are UTF-8.
   */
  function read3gppString(data, start, end) {
    if (start >= end) return { text: '', next: end };
    var stop = start;
    while (stop < end && data[stop] !== 0) stop++;
    var text = '';
    try {
      if (data[start] === 0xfe && data[start + 1] === 0xff) {
        text = new TextDecoder('utf-16be').decode(data.subarray(start + 2, stop));
      } else if (data[start] === 0xff && data[start + 1] === 0xfe) {
        text = new TextDecoder('utf-16le').decode(data.subarray(start + 2, stop));
      } else {
        text = new TextDecoder('utf-8').decode(data.subarray(start, stop));
      }
    } catch (e) {
      for (var i = start; i < stop; i++) text += String.fromCharCode(data[i]);
    }
    return { text: text.replace(/\0+$/, ''), next: Math.min(stop + 1, end) };
  }

  /**
   * 3GPP asset metadata boxes inside `udta` (TS 26.244 §8.2): all are full
   * boxes, most carry a packed language followed by a null-terminated string.
   * @returns true when the box was decoded.
   */
  function parse3gppUdta(br, type, node, ps, pe, P) {
    var data = br.u8;
    if (looksLikeIlistData(br, ps, pe)) return false;
    if (pe - ps < 4) return false;
    var fb = readFull(br, ps, node);
    var q = ps + 4;

    if (type === 'yrrc') {
      if (q + 2 > pe) return true;
      var year = br.u16at(q);
      MA.nodeField(node, 'recording_year', year, q, 2);
      addMeta(P, 'year', String(year));
      return true;
    }
    if (type === 'urat') {
      if (q + 1 > pe) return true;
      var star = data[q];
      MA.nodeField(node, 'star_rating', star === 0 ? '0 (unrated)' : String(star),
                   q, 1);
      if (star) addMeta(P, 'rating', String(star));
      return true;
    }
    if (type === 'thmb') {
      if (q + 4 > pe) return true;
      MA.nodeField(node, 'format', "'" + br.fourcc(q) + "'", q, 4);
      MA.nodeField(node, 'thumbnail data', MA.formatSize(pe - q - 4), q + 4,
                   Math.min(pe - q - 4, 32));
      return true;
    }

    // Rating and classification put their 4-character codes before the
    // Pad(1) + Language(15) field.
    if (type === 'rtng') {
      if (q + 8 > pe) return true;
      MA.nodeField(node, 'rating_entity', "'" + br.fourcc(q) + "'", q, 4);
      MA.nodeField(node, 'rating_criteria', "'" + br.fourcc(q + 4) + "'", q + 4, 4);
      q += 8;
      if (q + 2 > pe) return true;
      MA.nodeField(node, 'language', packedLanguage(br.u16at(q)), q, 2);
      q += 2;
      var ratingInfo = read3gppString(data, q, pe).text;
      MA.nodeField(node, 'rating_information', ratingInfo, q, pe - q);
      addMeta(P, 'rating', ratingInfo);
      return true;
    }
    if (type === 'clsf') {
      if (q + 6 > pe) return true;
      MA.nodeField(node, 'classification_entity', "'" + br.fourcc(q) + "'", q, 4);
      MA.nodeField(node, 'classification_table', br.u16at(q + 4), q + 4, 2);
      q += 6;
      if (q + 2 > pe) return true;
      MA.nodeField(node, 'language', packedLanguage(br.u16at(q)), q, 2);
      q += 2;
      var classInfo = read3gppString(data, q, pe).text;
      MA.nodeField(node, 'classification_information', classInfo, q, pe - q);
      addMeta(P, 'classification', classInfo);
      return true;
    }

    // Every remaining box starts with Pad(1) + Language(15).
    if (q + 2 > pe) return true;
    var lang = packedLanguage(br.u16at(q));
    MA.nodeField(node, 'language', lang, q, 2);
    q += 2;
    if (type === 'loci') {
      var place = read3gppString(data, q, pe);
      MA.nodeField(node, 'place_name', place.text, q, place.next - q);
      q = place.next;
      if (q + 13 > pe) return true;
      MA.nodeField(node, 'role', data[q], q, 1);
      var lon = br.u32at(q + 1), lat = br.u32at(q + 5), alt = br.u32at(q + 9);
      function fixed16(v) { return (v > 0x7fffffff ? v - 0x100000000 : v) / 65536; }
      MA.nodeField(node, 'longitude', fixed16(lon).toFixed(4) + '°', q + 1, 4);
      MA.nodeField(node, 'latitude', fixed16(lat).toFixed(4) + '°', q + 5, 4);
      MA.nodeField(node, 'altitude', fixed16(alt).toFixed(2) + ' m', q + 9, 4);
      q += 13;
      var body = read3gppString(data, q, pe);
      MA.nodeField(node, 'astronomical_body', body.text, q, body.next - q);
      var notes = read3gppString(data, body.next, pe);
      MA.nodeField(node, 'additional_notes', notes.text, body.next, pe - body.next);
      addMeta(P, 'location', place.text + ' (' + fixed16(lon).toFixed(4) + ', ' +
        fixed16(lat).toFixed(4) + ')');
      return true;
    }
    if (type === 'kywd') {
      if (q + 1 > pe) return true;
      var count = data[q++];
      var words = [];
      for (var i = 0; i < count && q < pe; i++) {
        var size = data[q++];
        var kw = read3gppString(data, q, Math.min(q + size, pe));
        words.push(kw.text);
        q += size;
      }
      MA.nodeField(node, 'keyword_count', count, ps + 6, 1);
      if (words.length) MA.nodeField(node, 'keywords', words.join(', '), ps + 7, pe - ps - 7);
      addMeta(P, 'keywords', words.join(', '));
      return true;
    }

    var value = read3gppString(data, q, pe);
    var label = { titl: 'title', dscp: 'description', cprt: 'copyright',
                  perf: 'performer', auth: 'author', gnre: 'genre',
                  albm: 'album', coll: 'collection' }[type] || type;
    MA.nodeField(node, label, value.text, q, value.next - q);
    if (type === 'albm' && value.next < pe) {
      MA.nodeField(node, 'track_number', data[value.next], value.next, 1);
    }
    addMeta(P, META_KEYS[type] || label, value.text);
    return true;
  }

  /** Decode QuickTime user-data text: UTF-16 with a BOM, otherwise UTF-8. */
  function decodeQtText(data, start, end) {
    if (start >= end) return '';
    var text = '';
    try {
      if (data[start] === 0xfe && data[start + 1] === 0xff) {
        text = new TextDecoder('utf-16be').decode(data.subarray(start + 2, end));
      } else if (data[start] === 0xff && data[start + 1] === 0xfe) {
        text = new TextDecoder('utf-16le').decode(data.subarray(start + 2, end));
      } else {
        text = new TextDecoder('utf-8').decode(data.subarray(start, end));
      }
    } catch (e) {
      for (var i = start; i < end; i++) text += String.fromCharCode(data[i]);
    }
    return text.replace(/^\uFEFF/, '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  }

  /**
   * QuickTime user-data text atom (QTFF "User Data"): a 16-bit text length,
   * the text, then the language code. International text uses a 32-bit length
   * and a language field before the text.
   */
  function looksLikeIlistData(br, ps, pe) {
    return pe - ps >= 8 && br.u32at(ps) >= 8 && br.fourcc(ps + 4) === 'data';
  }

  function parseQtUserData(br, type, node, ps, pe, P) {
    var data = br.u8;
    // An iTunes item wraps its value in a child `data` box — leave it to the
    // ilst walker instead of reading the child header as text.
    if (looksLikeIlistData(br, ps, pe)) return false;
    if (pe - ps < 3) return false;

    var text = null, langPos = -1;
    var len16 = br.u16at(ps);
    if (len16 > 0 && ps + 2 + len16 <= pe) {
      text = decodeQtText(data, ps + 2, ps + 2 + len16);
      langPos = ps + 2 + len16;
    } else if (pe - ps >= 6) {
      var len32 = br.u32at(ps);
      if (len32 >= 2 && ps + 4 + len32 <= pe) {
        MA.nodeField(node, 'language_code', br.u16at(ps + 4), ps + 4, 2);
        text = decodeQtText(data, ps + 6, ps + 4 + len32);
      }
    }
    if (!text) return false;

    var key = META_KEYS[type] || type.replace(/^\u00a9/, '');
    MA.nodeField(node, key, text, ps, Math.min(pe - ps, 64));
    addMeta(P, key, text);
    if (langPos >= 0 && langPos + 2 <= pe) {
      // QuickTime user-data language is a Macintosh language code, not the
      // packed ISO-639-2/T value used by 3GPP.
      MA.nodeField(node, 'language_code', br.u16at(langPos), langPos, 2);
    }
    return true;
  }

  function brandName(brand) {
    var m = {
      isom: 'ISO Base Media', iso2: 'ISO Base Media v2', iso4: 'ISO Base Media v4',
      iso5: 'ISO Base Media v5', iso6: 'ISO Base Media v6', mp41: 'MP4 v1',
      mp42: 'MP4 v2', avc1: 'MP4 (AVC)', dash: 'DASH segment', msdh: 'DASH segment',
      cmfc: 'CMAF chunk', cmfs: 'CMAF segment', iso8: 'ISO Base Media v8',
      M4V: 'Apple M4V', M4A: 'Apple M4A', M4P: 'Apple M4P', qt: 'QuickTime',
      'qt  ': 'QuickTime',
      /* 3GPP TS 26.244 §5.4 profile brands (Release 9 and later). */
      '3gp9': '3GPP Basic profile', '3gg9': '3GPP General profile',
      '3gs9': '3GPP Streaming-server profile', '3gr9': '3GPP Progressive-download profile',
      '3gt9': '3GPP Media Stream Recording profile', '3gf9': '3GPP File-delivery server profile',
      '3ge9': '3GPP Extended-presentation profile', '3gh9': '3GPP Adaptive-Streaming profile',
      '3gm9': '3GPP Media Segment profile',
      /* Earlier release brands. */
      '3gp4': '3GPP Release 4', '3gp5': '3GPP Release 5', '3gp6': '3GPP Release 6',
      '3gp7': '3GPP Release 7', '3gp8': '3GPP Release 8',
      '3ge6': '3GPP Extended-presentation Release 6',
      '3ge7': '3GPP Extended-presentation Release 7',
      '3gg6': '3GPP General Release 6', '3gr6': '3GPP Progressive-download Release 6',
      '3gs6': '3GPP Streaming-server Release 6', '3gt8': '3GPP Media Stream Recording Release 8',
      '3g2a': '3GPP2', '3g2b': '3GPP2', '3g2c': '3GPP2',
      avif: 'AVIF image', avis: 'AVIF sequence', heic: 'HEIF image', heix: 'HEIF image',
      hevc: 'HEIF (HEVC)', mif1: 'HEIF image', msf1: 'HEIF sequence',
      f4v: 'Flash MP4', f4a: 'Flash audio', isml: 'Smooth Streaming'
    };
    return m[brand] || brand;
  }

  /** True for the 3GPP / 3GPP2 file-format brands. */
  function is3gpBrand(brand) {
    return /^3g[pgehfsmtr][0-9]$/.test(brand) || /^3g2[abc]$/.test(brand);
  }

  /* ================================================================ main */

  function parse(ctx) {
    var data = ctx.data;
    var br = new MA.ByteReader(data);

    var P = {
      brand: '', brandName: '', minorVersion: 0, compatible: [],
      mvhd: null,
      traks: [],          // track state, in declaration order
      trak: null,         // track currently being walked
      fragmentTrak: null, // trak resolved via tfhd track_ID inside a moof
      trex: {},           // track_ID -> fragment defaults
      metadata: [],
      metaSeen: {},
      structures: [],
      notes: [],
      fragments: [],      // samples discovered in moof boxes
      fragCount: 0,
      maxDepth: 0,
      boxesSeen: 0
    };

    walkBoxes(br, 0, data.length, 0, P, P.structures, null);

    var result = {
      formatId: 'mp4',
      formatName: 'MP4 (ISO Base Media File Format)',
      durationSec: null,
      bitrate: null,
      tracks: [],
      metadata: P.metadata,
      structures: P.structures,
      frames: [],
      notes: P.notes,
      codecContexts: {},
      extra: []
    };

    if (P.mvhd && P.mvhd.timescale > 0) {
      result.durationSec = P.mvhd.duration / P.mvhd.timescale;
      result.extra.push({ label: 'Timescale', value: P.mvhd.timescale + ' ticks/s' });
    }
    // Pre-ISO QuickTime movies often have no ftyp: they start directly with
    // moov/mdat/wide. A movie header is enough to recognise that layout.
    if (!P.brand && P.mvhd) P.brand = 'qt  ';
    if (P.brand) {
      result.brand = P.brand;
      result.brandName = brandName(P.brand);
      if (is3gpBrand(P.brand)) {
        result.formatName = (/^3g2/.test(P.brand) ? '3GPP2 (3G2)' : '3GPP (3GP)') +
          ' — ' + P.brand + ' (' + result.brandName + ')';
        result.extra.push({ label: '3GPP brand', value: P.brand + ' — ' + result.brandName });
        var relBrands = P.compatible.filter(function (b) { return is3gpBrand(b); });
        if (relBrands.length) {
          result.extra.push({ label: '3GPP compatible brands', value: relBrands.join(', ') });
        }
      } else if (P.brand === 'qt  ' || P.brand.indexOf('qt') === 0) {
        result.formatName = 'QuickTime (MOV) — ' + brandName(P.brand);
      } else {
        result.formatName = (HEIF_BRANDS[P.brand] ? 'HEIF/HEIC image (ISO BMFF)' : 'MP4 (ISO BMFF)') + ' — ' + P.brand;
      }
      if (P.compatible.length) {
        result.extra.push({ label: 'Compatible brands', value: P.compatible.join(', ') });
      }
    }
    if (P.fragCount) {
      result.extra.push({ label: 'Movie fragments', value: String(P.fragCount) });
      result.formatName += ' (fragmented)';
    }

    // ---- tracks + frames -------------------------------------------------
    var frames = [];
    P.traks.forEach(function (tk) {
      var built = buildTrack(tk, P, result, data);
      if (built) {
        result.tracks.push(built.track);
        if (built.configFrame) frames.push(built.configFrame);
        for (var i = 0; i < built.frames.length; i++) frames.push(built.frames[i]);
      }
    });

    // Fragment samples are attributed to their track and merged in.
    if (P.fragCount || P.traks.some(function (tk) { return tk.truns && tk.truns.length; })) {
      var fragFrames = buildFragmentFrames(P, result, data);
      for (var f = 0; f < fragFrames.length && frames.length < MAX_FRAMES; f++) frames.push(fragFrames[f]);
    }

    // HEIF/AVIF: expose every image item as an image "frame" — the primary
    // picture plus thumbnails/derivatives — with dimensions, storage extents
    // and item roles resolved from ipma/iref.
    var imageItems = collectImageItems(P);
    if (imageItems.length) buildImageItemFrames(P, result, frames, imageItems);

    // MediaInfo-style container stats: mdat distribution, faststart layout,
    // movie timestamps and per-type stream counts.
    pushContainerStats(P, result, ctx);

    frames.sort(function (a, b) {
      return (a.offset - b.offset) || ((a.dtsSec || 0) - (b.dtsSec || 0));
    });
    if (frames.length > MAX_FRAMES) {
      frames.length = MAX_FRAMES;
      result.notes.push('Frame list capped at ' + MAX_FRAMES + ' samples.');
    }
    // Re-number so the list reads 1..N after sorting.
    frames.forEach(function (fr, i) { fr.listIndex = i + 1; });
    result.frames = frames;

    // ---- bitrate ---------------------------------------------------------
    var bytes = 0, dur = 0;
    result.tracks.forEach(function (t) {
      if (t.bitrate && t.durationSec) bytes += t.bitrate * t.durationSec / 8;
      dur = Math.max(dur, t.durationSec || 0);
    });
    if (dur > 0 && bytes > 0) result.bitrate = Math.round(bytes * 8 / dur);
    else if (dur > 0) result.bitrate = Math.round(ctx.size * 8 / dur);

    if (!result.frames.length && !P.notes.length) {
      P.notes.push('No samples were found. The file may use a layout this build does not expand yet.');
    }
    return result;
  }

  /* ======================================================== HEIF image items */

  /**
   * MediaInfo-style container stats: which bytes are header, how much is
   * media data (mdat), what trails the last mdat, whether the file is
   * faststart (moov before the first mdat), plus movie timestamps.
   */
  function pushContainerStats(P, result, ctx) {
    var counts = {};
    result.tracks.forEach(function (t) { counts[t.type] = (counts[t.type] || 0) + 1; });
    if (Object.keys(counts).length) {
      result.extra.push({
        label: 'Streams',
        value: Object.keys(counts).map(function (k) { return k + ' ' + counts[k]; }).join(', ')
      });
    }

    var firstMdat = null, lastMdat = null, moovOffset = null;
    (function walk(nodes) {
      (nodes || []).forEach(function (n) {
        if (n.code === 'mdat') {
          if (!firstMdat) firstMdat = n;
          lastMdat = n;
        } else if (n.code === 'moov' && moovOffset == null) {
          moovOffset = n.offset;
        }
        if (n.code !== 'mdat') walk(n.children);
      });
    })(result.structures);
    if (firstMdat) {
      var dataBytes = 0;
      // MediaInfo counts every byte inside mdat boxes, headers included.
      (function sumMdat(nodes) {
        (nodes || []).forEach(function (n) {
          if (n.code === 'mdat') dataBytes += n.size;
          if (n.code !== 'mdat') sumMdat(n.children);
        });
      })(result.structures);
      result.extra.push({ label: 'Header size', value: MA.formatSize(firstMdat.offset) });
      result.extra.push({ label: 'Media data size', value: MA.formatSize(dataBytes) });
      var footer = Math.max(0, ctx.size - (lastMdat.offset + lastMdat.size));
      if (footer > 0) result.extra.push({ label: 'Footer size', value: MA.formatSize(footer) });
      if (moovOffset != null) {
        result.extra.push({
          label: 'Streamable',
          value: moovOffset < firstMdat.offset ? 'yes — moov precedes mdat (faststart)'
                                               : 'no — mdat precedes moov'
        });
      }
    }

    var encDate = macTime(P.mvhd && P.mvhd.creation);
    var tagDate = macTime(P.mvhd && P.mvhd.modification);
    if (encDate) result.extra.push({ label: 'Encoded date', value: encDate });
    if (tagDate) result.extra.push({ label: 'Tagged date', value: tagDate });
  }

  /**
   * mvhd timestamps use two conventions in the wild: QuickTime-era tools
   * write seconds since 1904 (Mac epoch), ffmpeg & friends write Unix
   * seconds. A value at or beyond the Mac epoch of 1970-01-01 (2082844800)
   * can only be a post-1970 Mac-epoch date, so split on that.
   */
  function macTime(t) {
    if (!t) return null;
    try {
      var ms = t >= 2082844800 ? (t - 2082844800) * 1000 : t * 1000;
      var d = new Date(ms);
      if (isNaN(d.getTime()) || d.getFullYear() < 1971) return null;
      return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
    } catch (e) { return null; }
  }

  /**
   * Resolve ipma associations (item → ipco property indexes) into per-item
   * properties: ispe dimensions, irot rotation, pixi channel info and the
   * codec configuration record (hvcC/av1C).
   */
  function resolveItemProps(P) {
    Object.keys(P.ipma || {}).forEach(function (idStr) {
      var it = P.items && P.items[idStr];
      if (!it) return;
      it.props = it.props || {};
      (P.ipma[idStr] || []).forEach(function (a) {
        var prop = P.ipcoProps && P.ipcoProps[a.index - 1];
        if (!prop) return;
        if (prop.type === 'ispe' && prop.ispe && (!it.props.ispe || it.props.ispeFromOrder)) {
          it.props.ispe = { width: prop.ispe.width, height: prop.ispe.height };
          delete it.props.ispeFromOrder;
        } else if (prop.type === 'irot' && prop.irot != null && it.props.irot == null) {
          it.props.irot = prop.irot;
        } else if (prop.type === 'pixi' && prop.pixi && !it.props.pixi) {
          it.props.pixi = prop.pixi;
        } else if (prop.cfg && !it.props.cfg) {
          it.props.cfg = prop.cfg;
        }
      });
    });
  }

  /** All items carrying a picture, primary first. */
  function collectImageItems(P) {
    resolveItemProps(P);
    var items = P.items || {};
    var iloc = P.iloc || {};
    var out = [];
    Object.keys(items).forEach(function (idStr) {
      var id = Number(idStr);
      var it = items[idStr];
      var isImage = IMAGE_ITEM_TYPES[it.type] ||
        (P.metaHandler === 'pict' && !/^(mime|Exif|feop|ipc[OC])$/.test(it.type));
      if (!isImage) return;
      var role = null, roleOf = null;
      (P.itemRefs || []).forEach(function (r) {
        if (r.from === id && ITEM_ROLE_NAME[r.type] && !role) {
          role = ITEM_ROLE_NAME[r.type];
          roleOf = r.to && r.to.length ? r.to[0] : null;
        }
      });
      out.push({ id: id, item: it, iloc: iloc[idStr] || null,
                 isPrimary: id === P.primaryItem, role: role, roleOf: roleOf });
    });
    out.sort(function (a, b) { return (b.isPrimary - a.isPrimary) || (a.id - b.id); });
    return out;
  }

  /**
   * One image frame per HEIF/AVIF item plus a single image track. The frame
   * syntax carries the item metadata (role, dimensions, extents) and, when a
   * decoder configuration record is bound via ipma, its SPS/PPS tables.
   */
  function buildImageItemFrames(P, result, frames, imageItems) {
    var primary = null;
    imageItems.forEach(function (e) { if (e.isPrimary && !primary) primary = e; });
    if (!primary) primary = imageItems[0];
    var pispe = primary.item.props && primary.item.props.ispe;
    var pcfg = primary.item.props && primary.item.props.cfg;

    var imageTrack = {
      id: 0, type: 'image',
      codec: (pcfg && pcfg.codecId) || primary.item.type,
      codecName: CODEC_NAME[primary.item.type] || 'HEIF/AVIF image item',
      width: pispe ? pispe.width : null,
      height: pispe ? pispe.height : null,
      sampleCount: imageItems.length,
      streamSize: null,
      language: '',
      extra: []
    };

    imageItems.forEach(function (entry, i) {
      var it = entry.item;
      var ispe = it.props && it.props.ispe;
      var icfg = it.props && it.props.cfg;
      var extents = ((entry.iloc && entry.iloc.extents) || []).filter(function (x) { return x.length > 0; });
      var offset = extents.length ? extents[0].offset : 0;
      var size = extents.reduce(function (s, x) { return s + x.length; }, 0);
      imageTrack.streamSize = (imageTrack.streamSize || 0) + size;

      var roleText = entry.isPrimary ? 'primary' : (entry.role || 'image');
      if (entry.role === 'thumbnail' && entry.roleOf != null) roleText += ' of item ' + entry.roleOf;
      var label = 'Item ' + entry.id + ' (' + it.type + ')' +
        (ispe ? ' · ' + ispe.width + '×' + ispe.height : '') +
        ' — ' + roleText;

      var rows = [
        { name: 'item_ID', syntax: '', bits: '', value: entry.id, note: '', offset: 0, depth: 0 },
        { name: 'item_type', syntax: '', bits: '', value: "'" + it.type + "'", note: it.name || '', offset: 0, depth: 0 },
        { name: 'role', syntax: '', bits: '', value: roleText,
          note: entry.isPrimary ? 'from pitm' : (entry.role ? 'from iref' : ''), offset: 0, depth: 0 },
        { name: 'width', syntax: '', bits: '', value: ispe ? ispe.width : '—',
          note: ispe ? '' : 'no ispe property', offset: 0, depth: 0 },
        { name: 'height', syntax: '', bits: '', value: ispe ? ispe.height : '—', note: '', offset: 0, depth: 0 }
      ];
      if (it.props.irot != null) {
        rows.push({ name: 'rotation', syntax: '', bits: '', value: it.props.irot + '°', note: 'irot property', offset: 0, depth: 0 });
      }
      if (it.props.pixi) {
        rows.push({ name: 'pixel_info', syntax: '', bits: '',
                    value: it.props.pixi.channels + ' channel(s), ' + it.props.pixi.bits + ' bit(s)',
                    note: 'pixi property', offset: 0, depth: 0 });
      }
      if (icfg && icfg.info && icfg.info.profile != null) {
        rows.push({ name: 'profile', syntax: '', bits: '', value: String(icfg.info.profile), note: '', offset: 0, depth: 0 });
        rows.push({ name: 'level', syntax: '', bits: '', value: String(icfg.info.level), note: '', offset: 0, depth: 0 });
      }
      if (it.hidden) {
        rows.push({ name: 'hidden_item', syntax: '', bits: '', value: 'yes', note: '', offset: 0, depth: 0 });
      }
      extents.forEach(function (x, xi) {
        rows.push({ name: 'extent[' + xi + '].offset', syntax: '', bits: '', value: MA.hex(x.offset, 8), note: '', offset: x.offset, depth: 0 });
        rows.push({ name: 'extent[' + xi + '].length', syntax: '', bits: '', value: x.length + ' bytes', note: '', offset: x.offset, depth: 0 });
      });

      var tables = [MA.synSection('HEIF item', label, rows)];
      if (icfg && icfg.tables) {
        for (var t = 0; t < icfg.tables.length; t++) {
          if (icfg.tables[t]) tables.push(icfg.tables[t]);
        }
      }

      frames.push({
        track: 0, index: i + 1, type: 'image', kind: 'image',
        codec: (icfg && icfg.codecId) || it.type,
        codecName: CODEC_NAME[it.type] || '',
        offset: offset, size: size, keyframe: true, label: label,
        tables: tables,
        imageInfo: {
          role: roleText,
          width: ispe ? ispe.width : null,
          height: ispe ? ispe.height : null,
          codec: (icfg && icfg.codecId) || it.type,
          codecName: CODEC_NAME[it.type] || it.type,
          params: [
            icfg && icfg.info && icfg.info.profile != null ? 'profile ' + icfg.info.profile : null,
            icfg && icfg.info && icfg.info.level != null ? 'level ' + icfg.info.level : null,
            it.props.irot != null ? 'rotated ' + it.props.irot + '°' : null,
            it.props.pixi ? it.props.pixi.channels + 'ch ' + it.props.pixi.bits + 'bit' : null
          ].filter(Boolean).join(', ')
        }
        /* No preview recipe: the extent is a raw coded bitstream (HEVC/AV1),
         * not a self-contained image file — browsers cannot decode it. */
      });
    });

    var parts = imageItems.map(function (e) {
      var ispe = e.item.props && e.item.props.ispe;
      return 'item ' + e.id + (e.isPrimary ? ' (primary)' : (e.role ? ' (' + e.role + ')' : '')) +
        (ispe ? ' ' + ispe.width + '×' + ispe.height : '');
    });
    result.notes.push('HEIF item layout: ' + parts.join(', ') + '.');
    result.extra.push({ label: 'Image items', value: String(imageItems.length) });
    result.extra.push({ label: 'Primary item',
                        value: primary.id + (pispe ? ' (' + pispe.width + '×' + pispe.height + ')' : '') });
    if (imageTrack.streamSize) {
      imageTrack.extra.push({ label: 'Image items bytes', value: MA.formatSize(imageTrack.streamSize) });
    }
    result.tracks.push(imageTrack);
  }

  /* ============================================================ box walker */

  function walkBoxes(br, start, end, depth, P, out, parentType) {
    if (depth > MAX_BOX_DEPTH) return out;
    var data = br.u8;
    var p = start;
    var limit = Math.min(end, data.length);

    while (p + 8 <= limit) {
      if (++P.boxesSeen > MAX_BOXES) {
        P.notes.push('Structure truncated after ' + MAX_BOXES + ' boxes.');
        break;
      }
      var boxStart = p;
      var size = br.u32at(p);
      var type = br.fourcc(p + 4);
      // QuickTime metadata uses a 0xA9 lead byte for ©-prefixed types
      // (©nam, ©too, ©swr …). Show it as © instead of the "....." fallback.
      if (br.u8at(p + 4) === 0xa9) {
        type = '©' + String.fromCharCode(br.u8at(p + 5), br.u8at(p + 6), br.u8at(p + 7));
      }
      var hdrLen = 8;
      var payloadStart = p + 8;

      if (size === 1) {
        if (p + 16 > limit) break;
        size = br.u64at(p + 8);
        hdrLen = 16; payloadStart = p + 16;
      } else if (size === 0) {
        size = limit - p;                    // box runs to the end of the file
      }
      if (size < hdrLen || boxStart + size > limit) {
        // A truncated final box is common in live captures; stop cleanly.
        if (!P.notes.length || P.notes[P.notes.length - 1].indexOf('truncated') < 0) {
          P.notes.push('Truncated box "' + type + '" at ' + MA.hex(boxStart, 8) +
                       ' (declared ' + size + ' bytes, only ' + (limit - boxStart) + ' available).');
        }
        break;
      }
      var boxEnd = boxStart + size;

      var node = MA.makeNode('box', type, BOX_NAMES[type] || '', boxStart, size);
      MA.nodeField(node, 'size', size + ' B', boxStart, 4);
      MA.nodeField(node, 'type', "'" + type + "'", boxStart + 4, 4);
      if (hdrLen === 16) MA.nodeField(node, 'largesize', String(size), boxStart + 8, 8);
      if (type === 'uuid' && payloadStart + 16 <= boxEnd) {
        MA.nodeField(node, 'usertype', br.guid(payloadStart), payloadStart, 16);
      }

      // Fragment bookkeeping: `default-base-is-moof` resolves sample offsets
      // against the start of the enclosing moof, and each traf gets its own
      // tfhd which the following trun boxes refer to.
      var prevTrak = P.trak;
      var prevMoof = P.moofOffset;
      var prevTfhd = P.currentTfhd;
      var prevFragTrak = P.fragmentTrak;
      if (type === 'moof') { P.moofOffset = boxStart; P.fragmentTrak = null; }
      if (type === 'traf') { P.currentTfhd = null; P.fragmentTrak = null; }
      // Remember which metadata key the following `data` box belongs to.
      // iTunes items are named by their fourcc (©nam…), while keyed metadata
      // (mdta) items carry a 1-based index into the `keys` table, so the name
      // has to be resolved there.
      if (parentType === 'ilst') {
        var raw = br.u8;
        // Rebuild the type from the raw bytes: fourcc() replaces non-printable
        // bytes with '.', which would make ©nam and the mdta index items
        // (00 00 00 01 …) indistinguishable.
        var rawType = String.fromCharCode(raw[boxStart + 4], raw[boxStart + 5],
                                          raw[boxStart + 6], raw[boxStart + 7]);
        var itemKey = rawType;
        var keyLabel = '';
        if (META_KEYS[rawType]) {
          keyLabel = META_KEYS[rawType];
        } else if (/^[\x20-\x7e]{4}$/.test(rawType)) {
          itemKey = rawType;
        } else {
          // mdta items are 1-based indices into the keys table.
          var keyIdx = (((raw[boxStart + 4] << 24) >>> 0) +
                        (raw[boxStart + 5] << 16) + (raw[boxStart + 6] << 8) +
                        raw[boxStart + 7]) | 0;
          if (P.metaKeys && P.metaKeys[keyIdx - 1]) {
            itemKey = P.metaKeys[keyIdx - 1];
            keyLabel = itemKey;
          }
        }
        P.lastIlstKey = itemKey;
        if (keyLabel) {
          node.name = keyLabel;
          if (keyLabel !== rawType) MA.nodeField(node, 'key', keyLabel, boxStart + 4, 4);
        }
      }

      // A "trak" starts a new track context; everything inside it is routed there.
      if (type === 'trak') {
        P.trak = {
          index: P.traks.length, node: node,
          tkhd: null, mdhd: null, hdlr: null, samples: {}, config: {},
          stsdNode: null, built: null
        };
        P.traks.push(P.trak);
      }

      var childStart = payloadStart;
      var isContainer = CONTAINERS[type] || FULLBOX_CONTAINERS[type];
      if (FULLBOX_CONTAINERS[type]) {
        // QuickTime writes a `meta` box without the version/flags header, so
        // only consume those 4 bytes when the payload is not already a box
        // chain.
        if (!(type === 'meta' && isBoxChain(br, payloadStart, boxEnd))) {
          var fb = readFull(br, payloadStart, node);
          childStart = payloadStart + 4;
          if (type === 'iref') P.irefVersion = fb.version;
        } else {
          MA.nodeNote(node, 'QuickTime variant: no version/flags header');
        }
      }

      try {
        if (type === 'fiin' || type === 'strd') {
          // Both prepend a 16-bit entry_count before the box chain (`fiin` is
          // also a FullBox), so they cannot use the plain container path.
          var countPos = payloadStart;
          if (type === 'fiin') {
            readFull(br, payloadStart, node);
            countPos = payloadStart + 4;
          }
          var entryTotal = entryCount(br.u16at(countPos), countPos, boxEnd, 6, node, 'entry_count');
          MA.nodeField(node, 'entry_count', entryTotal, countPos, 2);
          node.children = walkBoxes(br, countPos + 2, boxEnd, depth + 1, P, [], type);
        } else if (type === 'stsd') {
          annotateStsd(br, node, payloadStart, boxEnd, P, depth);
        } else if (isContainer) {
          node.children = walkBoxes(br, childStart, boxEnd, depth + 1, P, [], type);
          if (type === 'trak') annotateTrakContainer(node, P.trak);
          else if (type === 'meta') annotateMeta(node);
          if (!node.children.length && boxEnd > childStart) {
            payloadFields(node, br, childStart, boxEnd);
          }
        } else if (parentType === 'iref') {
          parseIrefChild(br, type, node, payloadStart, boxEnd, P);
        } else if (parentType === 'tref') {
          parseTrefChild(br, type, node, payloadStart, boxEnd);
        } else if (parentType === 'trgr') {
          parseTrgrChild(br, node, payloadStart, boxEnd);
        } else if (!annotateBox(br, type, node, payloadStart, boxEnd, P, depth)) {
          // Unknown box: only descend when the payload really is a box chain
          // (isBoxChain checks raw fourcc bytes). Leaf boxes such as auth /
          // gnre / cprt carry text or integers, and must not grow phantom
          // children, so their bytes are surfaced as ASCII + hex instead.
          if (isBoxChain(br, payloadStart, boxEnd)) {
            node.children = walkBoxes(br, payloadStart, boxEnd, depth + 1, P, [], type);
          } else {
            payloadFields(node, br, payloadStart, boxEnd);
          }
        }
      } catch (e) {
        MA.nodeNote(node, 'Parse error: ' + (e && e.message || e));
        P.notes.push('Error parsing "' + type + '" at ' + MA.hex(boxStart, 8) + ': ' + (e && e.message || e));
      }

      // HEIF properties live in ipco as an ordered 1-based list; ipma refers
      // to entries by that index. Capture what each property box told us.
      if (parentType === 'ipco') {
        P.ipcoProps = P.ipcoProps || [];
        P.ipcoProps.push({
          index: P.ipcoProps.length + 1, type: type, node: node,
          ispe: (type === 'ispe' && P.lastIspe) ? { width: P.lastIspe.width, height: P.lastIspe.height } : null,
          irot: (type === 'irot' && P.lastIrot != null) ? P.lastIrot : null,
          pixi: (type === 'pixi' && P.lastPixi) ? P.lastPixi : null,
          cfg: node._codecCfg || null
        });
      }

      if (type === 'trak') P.trak = prevTrak;
      if (type === 'moof') { P.moofOffset = prevMoof; P.fragmentTrak = prevFragTrak; }
      if (type === 'traf') { P.currentTfhd = prevTfhd; P.fragmentTrak = prevFragTrak; }

      out.push(node);
      if (boxEnd <= p) break;               // defensive: never spin
      p = boxEnd;
    }
    return out;
  }

  /**
   * Raw payload preview for boxes without a schema (auth, gnre, cprt, …).
   * Two field rows — an ASCII rendering and a hex dump — both anchored at the
   * payload start with the full payload length, so their offset links in the
   * structure panel jump to (and select) the bytes in the hex view.
   */
  function payloadFields(node, br, ps, pe) {
    var len = pe - ps;
    if (len <= 0) return;
    var data = br.u8;
    var show = Math.min(len, 64);
    var ascii = '', hex = '';
    for (var i = 0; i < show; i++) {
      var b = data[ps + i];
      ascii += (b >= 0x20 && b < 0x7f) ? String.fromCharCode(b) : '.';
      hex += MA.pad(b.toString(16), 2, '0') + (i % 8 === 7 && i !== show - 1 ? '  ' : ' ');
    }
    var tail = len > show ? '…' : '';
    MA.nodeField(node, 'ASCII', ascii + tail, ps, len);
    MA.nodeField(node, 'hex', hex.replace(/\s+$/, '') + (tail ? '  ' + tail : ''), ps, len);
  }

  /**
   * Strict "is a complete box chain" test. The fourcc bytes are inspected raw:
   * ByteReader.fourcc() maps non-printables to '.', so a version/flags header
   * (00 00 00 00) would pass a sanitised check. A size of 0 (extends to end)
   * is rejected too, because a real payload chain must be self-describing.
   */
  function isBoxChain(br, start, end) {
    if (end - start < 8) return false;
    var data = br.u8, p = start, n = 0;
    while (p + 8 <= end && n < 8) {
      var s = br.u32at(p);
      var len = s;
      if (s === 1) { if (p + 16 > end) return false; len = br.u64at(p + 8); }
      else if (s === 0) return false;
      if (len < 8 || p + len > end) return false;
      for (var i = 0; i < 4; i++) {
        var c = data[p + 4 + i];
        if (c < 0x20 || c > 0x7e) return false;
      }
      p += len; n++;
    }
    return n > 0 && p === end;
  }

  function readFull(br, ps, node) {
    var vf = br.u32at(ps);
    if (node) {
      MA.nodeField(node, 'version', (vf >>> 24), ps, 1);
      MA.nodeField(node, 'flags', '0x' + MA.pad((vf & 0xffffff).toString(16), 6, '0'), ps + 1, 3);
    }
    return { version: vf >>> 24, flags: vf & 0xffffff, p: ps + 4 };
  }

  /**
   * Clamp a file-declared count. Every table entry occupies at least
   * `minBytes`, so a count that cannot fit inside the box is corrupt; without
   * this a damaged stz2 count spins the bit-unpacking loop for billions of
   * iterations and locks the tab.
   */
  function entryCount(n, ps, pe, minBytes, node, label) {
    var max = Math.max(0, Math.floor((pe - ps) / Math.max(1, minBytes)));
    if (n > max) {
      if (node) MA.nodeField(node, label + ' (rejected: exceeds box size)', n + ' > max ' + max, ps, 4);
      return max;
    }
    return n;
  }

  /* ============================================================= annotators */

  function annotateTrakContainer(node, tk) {
    if (!tk) return;
    if (tk.tkhd) tk.tkhd.node = node.children.filter(function (c) { return c.code === 'tkhd'; })[0];
  }

  /** @returns true when the box type was recognised and annotated. */
  function annotateBox(br, type, node, ps, pe, P, depth) {
    var tk = P.trak;
    var data = br.u8;

    switch (type) {
      case 'ftyp': case 'styp': case 'ttyp': case 'otyp': {
        MA.nodeField(node, 'major_brand', "'" + br.fourcc(ps) + "'", ps, 4);
        MA.nodeField(node, 'minor_version', br.u32at(ps + 4), ps + 4, 4);
        var brands = [], q = ps + 8;
        while (q + 4 <= pe && brands.length < 64) { brands.push(br.fourcc(q)); q += 4; }
        MA.nodeField(node, 'compatible_brands', brands.join(', '), ps + 8, Math.max(0, q - ps - 8));
        if (type === 'ftyp') {
          P.brand = br.fourcc(ps);
          P.minorVersion = br.u32at(ps + 4);
          P.compatible = brands;
        }
        return true;
      }
      case 'pdin': parsePdin(br, node, ps, pe); return true;
      case 'prft': parsePrft(br, node, ps, pe); return true;
      case 'emsg': parseEmsg(br, node, ps, pe); return true;
      case 'tyco': {
        var types = [];
        for (var tp = ps; tp + 4 <= pe; tp += 4) types.push(br.fourcc(tp));
        MA.nodeField(node, 'type_combination', types.join(', '), ps, types.length * 4);
        return true;
      }
      case 'imda': {
        MA.nodeField(node, 'imda_ID', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'data', (pe - ps - 4) + ' bytes', ps + 4, Math.max(0, pe - ps - 4));
        return true;
      }
      case 'mere': {
        readFull(br, ps, node);
        MA.nodeField(node, 'first_metabox_handler_type', "'" + br.fourcc(ps + 4) + "'", ps + 4, 4);
        MA.nodeField(node, 'second_metabox_handler_type', "'" + br.fourcc(ps + 8) + "'", ps + 8, 4);
        MA.nodeField(node, 'metabox_relation', data[ps + 12], ps + 12, 1);
        return true;
      }
      case 'uuid': {
        payloadFields(node, br, Math.min(pe, ps + 16), pe);
        return true;
      }
      case 'mvhd': parseMvhd(br, node, ps, pe, P); return true;
      case 'tkhd': parseTkhd(br, node, ps, pe, tk); return true;
      case 'mdhd': parseMdhd(br, node, ps, pe, tk); return true;
      case 'hdlr': parseHdlr(br, node, ps, pe, tk, P); return true;
      case 'elst': parseElst(br, node, ps, pe, tk); return true;
      case 'elng': {
        readFull(br, ps, node);
        var language = readCString(data, ps + 4, pe);
        MA.nodeField(node, 'extended_language', language, ps + 4, pe - ps - 4);
        if (tk) tk.extendedLanguage = language;
        return true;
      }
      case 'kind': case 'tsel': {
        readFull(br, ps, node);
        var firstString = readCString(data, ps + 4, pe);
        MA.nodeField(node, type === 'kind' ? 'schemeURI' : 'switch_attribute',
                     firstString, ps + 4, pe - ps - 4);
        var valueStart = ps + 5 + firstString.length;
        if (valueStart < pe) {
          var secondString = readCString(data, valueStart, pe);
          MA.nodeField(node, type === 'kind' ? 'value' : 'attribute_list',
                       secondString, valueStart, pe - valueStart);
        }
        return true;
      }
      // 3GPP asset metadata boxes (TS 26.244 §8.2) live inside `udta`.
      case 'titl': case 'dscp': case 'perf': case 'auth':
      case 'albm': case 'coll': case 'yrrc': case 'urat': case 'thmb':
      case 'rtng': case 'clsf': case 'kywd': case 'loci': {
        return parse3gppUdta(br, type, node, ps, pe, P);
      }
      // QuickTime/iTunes user-data atoms. Genre is ambiguous: 3GPP stores a
      // language + string, QuickTime stores a 16-bit genre index.
      case 'gnre': {
        if (pe - ps >= 4 && parse3gppUdta(br, type, node, ps, pe, P)) return true;
        if (pe - ps >= 2) {
          MA.nodeField(node, 'genre_index', br.u16at(ps), ps, 2);
          return true;
        }
        return false;
      }
      case 'trkn': case 'disk': {
        if (looksLikeIlistData(br, ps, pe) || pe - ps < 8) return false;
        var indexNumber = br.u16at(ps + 2), totalNumber = br.u16at(ps + 4);
        MA.nodeField(node, type === 'trkn' ? 'track_number' : 'disk_number',
                     indexNumber + ' of ' + totalNumber, ps + 2, 4);
        addMeta(P, type === 'trkn' ? 'track' : 'disk',
                indexNumber + (totalNumber ? ' of ' + totalNumber : ''));
        return true;
      }
      case 'tmpo': {
        if (looksLikeIlistData(br, ps, pe) || pe - ps < 2) return false;
        MA.nodeField(node, 'tempo', br.u16at(ps) + ' BPM', ps, 2);
        addMeta(P, 'tempo', String(br.u16at(ps)));
        return true;
      }
      case 'cpil': case 'pgap': case 'stik': {
        if (looksLikeIlistData(br, ps, pe) || pe - ps < 1) return false;
        MA.nodeField(node, type === 'cpil' ? 'compilation' :
                     type === 'pgap' ? 'gapless_playback' : 'media_type',
                     br.u8at(ps), ps, 1);
        return true;
      }
      case 'cprt': {
        readFull(br, ps, node);
        var copyrightLanguage = br.u16at(ps + 4);
        MA.nodeField(node, 'language', packedLanguage(copyrightLanguage), ps + 4, 2);
        var copyrightText = read3gppString(data, ps + 6, pe).text;
        MA.nodeField(node, 'copyright', copyrightText, ps + 6, pe - ps - 6);
        addMeta(P, 'copyright', copyrightText);
        return true;
      }
      case 'gmin': {
        if (pe - ps < 16) { payloadFields(node, br, ps, pe); return true; }
        readFull(br, ps, node);
        var gp = ps + 4;
        MA.nodeField(node, 'graphicsmode', br.u16at(gp), gp, 2);
        MA.nodeField(node, 'opcolor', [br.u16at(gp + 2), br.u16at(gp + 4), br.u16at(gp + 6)].join(' '),
                     gp + 2, 6);
        var gminBalance = br.u16at(gp + 8);
        MA.nodeField(node, 'balance', (gminBalance >= 0x8000 ? gminBalance - 0x10000 : gminBalance) / 256,
                     gp + 8, 2);
        MA.nodeField(node, 'reserved', br.u16at(gp + 10), gp + 10, 2);
        return true;
      }
      case 'text': {
        // QuickTime text media information is a MatrixRecord, not a text string.
        if (pe - ps >= 36) {
          MA.nodeField(node, 'matrix', matrixString(br, ps), ps, 36);
          if (pe > ps + 36) payloadFields(node, br, ps + 36, pe);
        } else {
          payloadFields(node, br, ps, pe);
        }
        return true;
      }
      case 'vmhd': case 'smhd': case 'hmhd': case 'nmhd': case 'sthd': {
        readFull(br, ps, node);
        var mq = ps + 4;
        if (type === 'vmhd') {
          MA.nodeField(node, 'graphicsmode', br.u16at(mq), mq, 2);
          MA.nodeField(node, 'opcolor', [br.u16at(mq + 2), br.u16at(mq + 4), br.u16at(mq + 6)].join(' '),
                       mq + 2, 6);
        } else if (type === 'smhd') {
          var rawBal = br.u16at(mq);
          MA.nodeField(node, 'balance', ((rawBal >= 0x8000 ? rawBal - 0x10000 : rawBal) / 256),
                       mq, 2);
          MA.nodeField(node, 'reserved', br.u16at(mq + 2), mq + 2, 2);
        } else if (type === 'hmhd') {
          MA.nodeField(node, 'maxPDUsize', br.u16at(mq), mq, 2);
          MA.nodeField(node, 'avgPDUsize', br.u16at(mq + 2), mq + 2, 2);
          MA.nodeField(node, 'maxbitrate', br.u32at(mq + 4), mq + 4, 4);
          MA.nodeField(node, 'avgbitrate', br.u32at(mq + 8), mq + 8, 4);
        }
        return true;
      }
      case 'stts': parseStts(br, node, ps, pe, tk); return true;
      case 'ctts': parseCtts(br, node, ps, pe, tk); return true;
      case 'stsc': parseStsc(br, node, ps, pe, tk); return true;
      case 'stsz': parseStsz(br, node, ps, pe, tk, false); return true;
      case 'stz2': parseStsz(br, node, ps, pe, tk, true); return true;
      case 'stco': parseChunkOffsets(br, node, ps, pe, tk, false); return true;
      case 'co64': parseChunkOffsets(br, node, ps, pe, tk, true); return true;
      case 'stss': parseStss(br, node, ps, pe, tk); return true;
      case 'stsh': parseStsh(br, node, ps, pe); return true;
      case 'sdtp': parseSdtp(br, node, ps, pe, tk); return true;
      case 'sbgp': parseSbgp(br, node, ps, pe); return true;
      case 'sgpd': parseSgpd(br, node, ps, pe); return true;
      case 'saiz': parseSaiz(br, node, ps, pe); return true;
      case 'saio': parseSaio(br, node, ps, pe); return true;
      case 'subs': parseSubs(br, node, ps, pe); return true;
      case 'padb': parsePadb(br, node, ps, pe); return true;
      case 'stdp': parseStdp(br, node, ps, pe); return true;
      case 'stsl': parseStsl(br, node, ps, pe); return true;
      case 'cslg': parseCslg(br, node, ps, pe); return true;
      case 'dref': parseDref(br, node, ps, pe, P); return true;
      case 'url ': case 'urn ': {
        readFull(br, ps, node);
        if (type === 'url ') {
          MA.nodeField(node, 'location', readUtf8(data, ps + 4, pe), ps + 4, pe - ps - 4);
        } else {
          var urnName = readCString(data, ps + 4, pe);
          MA.nodeField(node, 'name', urnName, ps + 4, pe - ps - 4);
          var urnLocation = ps + 5 + urnName.length;
          if (urnLocation < pe) {
            MA.nodeField(node, 'location', readUtf8(data, urnLocation, pe), urnLocation, pe - urnLocation);
          }
        }
        return true;
      }
      case 'imdt': case 'snim': {
        readFull(br, ps, node);
        payloadFields(node, br, ps + 4, pe);
        return true;
      }
      case 'pasp': {
        MA.nodeField(node, 'hSpacing', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'vSpacing', br.u32at(ps + 4), ps + 4, 4);
        return true;
      }
      case 'clap': {
        MA.nodeField(node, 'cleanApertureWidthN', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'cleanApertureWidthD', br.u32at(ps + 4), ps + 4, 4);
        MA.nodeField(node, 'cleanApertureHeightN', br.u32at(ps + 8), ps + 8, 4);
        MA.nodeField(node, 'cleanApertureHeightD', br.u32at(ps + 12), ps + 12, 4);
        MA.nodeField(node, 'horizOffN', br.u32at(ps + 16), ps + 16, 4);
        MA.nodeField(node, 'horizOffD', br.u32at(ps + 20), ps + 20, 4);
        MA.nodeField(node, 'vertOffN', br.u32at(ps + 24), ps + 24, 4);
        MA.nodeField(node, 'vertOffD', br.u32at(ps + 28), ps + 28, 4);
        return true;
      }
      case 'clli': {
        MA.nodeField(node, 'max_content_light_level', br.u16at(ps), ps, 2);
        MA.nodeField(node, 'max_pic_average_light_level', br.u16at(ps + 2), ps + 2, 2);
        return true;
      }
      case 'mdcv': case 'smdm': {
        for (var primary = 0; primary < 3; primary++) {
          MA.nodeField(node, 'display_primaries[' + primary + '].x', br.u16at(ps + primary * 4), ps + primary * 4, 2);
          MA.nodeField(node, 'display_primaries[' + primary + '].y', br.u16at(ps + primary * 4 + 2), ps + primary * 4 + 2, 2);
        }
        MA.nodeField(node, 'white_point.x', br.u16at(ps + 12), ps + 12, 2);
        MA.nodeField(node, 'white_point.y', br.u16at(ps + 14), ps + 14, 2);
        MA.nodeField(node, 'luminance_max', br.u32at(ps + 16), ps + 16, 4);
        MA.nodeField(node, 'luminance_min', br.u32at(ps + 20), ps + 20, 4);
        return true;
      }
      case 'auxi': {
        readFull(br, ps, node);
        MA.nodeField(node, 'aux_track_type', readCString(data, ps + 4, pe), ps + 4, pe - ps - 4);
        return true;
      }
      case 'srat': {
        readFull(br, ps, node);
        var samplingRate = br.u32at(ps + 4);
        MA.nodeField(node, 'sampling_rate', samplingRate, ps + 4, 4);
        if (tk) tk.config.sampleRate = samplingRate;
        return true;
      }
      case 'colr': {
        var ctype = br.fourcc(ps);
        MA.nodeField(node, 'colour_type', "'" + ctype + "'", ps, 4);
        if (ctype === 'nclx' || ctype === 'nclc') {
          var cp = br.u16at(ps + 4), ct = br.u16at(ps + 6), cm = br.u16at(ps + 8);
          MA.nodeField(node, 'colour_primaries', enumText(COLOUR_PRIMARIES, cp), ps + 4, 2);
          MA.nodeField(node, 'transfer_characteristics', enumText(COLOUR_TRANSFER, ct), ps + 6, 2);
          MA.nodeField(node, 'matrix_coefficients', enumText(COLOUR_MATRIX, cm), ps + 8, 2);
          var fullRange = null;
          if (ctype === 'nclx') {
            fullRange = (br.u8at(ps + 10) >> 7) & 1;
            MA.nodeField(node, 'full_range_flag', fullRange +
                         (fullRange ? ' — full range (0–255 / 0–255)'
                                    : ' — limited range (16–235 / 16–240)'),
                         ps + 10, 1);
          }
          if (tk) tk.config.colour = { primaries: cp, transfer: ct, matrix: cm, fullRange: fullRange };
        } else if (ctype === 'prof' || ctype === 'rICC') {
          MA.nodeField(node, 'ICC profile', (pe - ps - 4) + ' bytes', ps + 4, pe - ps - 4);
        }
        return true;
      }
      case 'btrt': {
        MA.nodeField(node, 'bufferSizeDB', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'maxBitrate', br.u32at(ps + 4) + ' bps', ps + 4, 4);
        MA.nodeField(node, 'avgBitrate', br.u32at(ps + 8) + ' bps', ps + 8, 4);
        if (tk) { tk.config.maxBitrate = br.u32at(ps + 4); tk.config.avgBitrate = br.u32at(ps + 8); }
        return true;
      }
      case 'avcC': parseAvcC(br, node, ps, pe, tk, P); return true;
      case 'hvcC': parseHvcC(br, node, ps, pe, tk, P); return true;
      case 'vvcC': parseVvcC(br, node, ps, pe, tk, P); return true;
      case 'av1C': parseAv1C(br, node, ps, pe, tk, P); return true;
      case 'vpcC': parseVpcC(br, node, ps, pe, tk, P); return true;
      case 'esds': parseEsds(br, node, ps, pe, tk, P); return true;
      case 'iods': parseIods(br, node, ps, pe); return true;
      case 'tenc': parseTenc(br, node, ps, pe, P); return true;
      case 'senc': parseSenc(br, node, ps, pe, P); return true;
      case 'iKMS': {
        readFull(br, ps, node);
        MA.nodeField(node, 'kms_URI', readCString(data, ps + 4, pe) || '(empty)', ps + 4, pe - ps - 4);
        return true;
      }
      case 'iSFM': {
        readFull(br, ps, node);
        MA.nodeField(node, 'selective_encryption', br.u8at(ps + 4), ps + 4, 1);
        MA.nodeField(node, 'key_indicator_length', br.u8at(ps + 5) + ' bits', ps + 5, 1);
        MA.nodeField(node, 'IV_length', br.u8at(ps + 6) + ' bits', ps + 6, 1);
        return true;
      }
      case 'iSLT': {
        readFull(br, ps, node);
        MA.nodeField(node, 'salt', br.u64at(ps + 4), ps + 4, 8);
        return true;
      }
      case 'ftab': parseFtab(br, node, ps, pe); return true;
      case 'txtC': {
        readFull(br, ps, node);
        MA.nodeField(node, 'text', readUtf8(data, ps + 4, pe), ps + 4, pe - ps - 4);
        return true;
      }
      case 'name': {
        MA.nodeField(node, 'name', readUtf8(data, ps, pe), ps, pe - ps);
        return true;
      }
      case 'tims': {
        MA.nodeField(node, 'time_scale', br.u32at(ps), ps, 4);
        return true;
      }
      case 'tsro': {
        var tsroOff = br.u32at(ps);
        MA.nodeField(node, 'time_offset', tsroOff >= 0x80000000 ? tsroOff - 0x100000000 : tsroOff, ps, 4);
        return true;
      }
      case 'tssy': {
        MA.nodeField(node, 'timestamp_sync', br.u32at(ps), ps, 4);
        return true;
      }
      case 'stvi': {
        readFull(br, ps, node);
        var stviWord = br.u32at(ps + 4);
        MA.nodeField(node, 'single_view_allowed', stviWord & 3, ps + 4, 4);
        MA.nodeField(node, 'stereo_scheme', br.u32at(ps + 8), ps + 8, 4);
        var stviLen = br.u32at(ps + 12);
        MA.nodeField(node, 'length', stviLen, ps + 12, 4);
        if (stviLen && ps + 16 + stviLen <= pe) {
          MA.nodeField(node, 'stereo_indication_type',
                       hexBytes(br, ps + 16, Math.min(stviLen, 16)), ps + 16, stviLen);
        }
        return true;
      }
      case 'stri': {
        readFull(br, ps, node);
        MA.nodeField(node, 'switch_group', br.u16at(ps + 4), ps + 4, 2);
        MA.nodeField(node, 'alternate_group', br.u16at(ps + 6), ps + 6, 2);
        MA.nodeField(node, 'sub_track_ID', br.u32at(ps + 8), ps + 8, 4);
        var attrs = [];
        for (var ap = ps + 12; ap + 4 <= pe; ap += 4) attrs.push(br.fourcc(ap));
        if (attrs.length) MA.nodeField(node, 'attribute_list', attrs.join(', '), ps + 12, attrs.length * 4);
        return true;
      }
      case 'stsg': {
        readFull(br, ps, node);
        MA.nodeField(node, 'grouping_type', "'" + br.fourcc(ps + 4) + "'", ps + 4, 4);
        var stsgCount = entryCount(br.u16at(ps + 8), ps + 8, pe, 2, node, 'item_count');
        MA.nodeField(node, 'item_count', stsgCount, ps + 8, 2);
        var stsgIds = [];
        for (var si = 0; si < stsgCount && ps + 10 + si * 4 + 4 <= pe; si++) {
          stsgIds.push(br.u32at(ps + 10 + si * 4));
        }
        if (stsgIds.length) MA.nodeField(node, 'item_IDs', stsgIds.join(', '), ps + 10, stsgIds.length * 4);
        return true;
      }
      case 'segr': parseSegr(br, node, ps, pe); return true;
      case 'fpar': parseFpar(br, node, ps, pe); return true;
      case 'fecr': case 'fire': parseReservoir(br, node, ps, pe); return true;
      case 'gitn': parseGitn(br, node, ps, pe); return true;
      case 'tpay': {
        MA.nodeField(node, 'bytes_sent', br.u32at(ps), ps, 4);
        return true;
      }
      case 'clef': {
        MA.nodeField(node, 'cleanApertureWidthN', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'cleanApertureWidthD', br.u32at(ps + 4), ps + 4, 4);
        MA.nodeField(node, 'cleanApertureHeightN', br.u32at(ps + 8), ps + 8, 4);
        MA.nodeField(node, 'cleanApertureHeightD', br.u32at(ps + 12), ps + 12, 4);
        MA.nodeField(node, 'horizOffN', br.u32at(ps + 16), ps + 16, 4);
        MA.nodeField(node, 'horizOffD', br.u32at(ps + 20), ps + 20, 4);
        MA.nodeField(node, 'vertOffN', br.u32at(ps + 24), ps + 24, 4);
        MA.nodeField(node, 'vertOffD', br.u32at(ps + 28), ps + 28, 4);
        return true;
      }
      case 'prof': case 'enof': {
        MA.nodeField(node, 'widthN', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'widthD', br.u32at(ps + 4), ps + 4, 4);
        MA.nodeField(node, 'heightN', br.u32at(ps + 8), ps + 8, 4);
        MA.nodeField(node, 'heightD', br.u32at(ps + 12), ps + 12, 4);
        return true;
      }
      case 'dvcC': case 'dvvC': {
        MA.nodeField(node, 'dv_version_major', data[ps], ps, 1);
        MA.nodeField(node, 'dv_version_minor', data[ps + 1], ps + 1, 1);
        var b = data[ps + 2];
        MA.nodeField(node, 'dv_profile', b >> 1, ps + 2, 1);
        MA.nodeField(node, 'dv_level', ((b & 1) << 5) | (data[ps + 3] >> 3), ps + 2, 2);
        MA.nodeField(node, 'rpu_present_flag', (data[ps + 3] >> 2) & 1, ps + 3, 1);
        MA.nodeField(node, 'el_present_flag', (data[ps + 3] >> 1) & 1, ps + 3, 1);
        MA.nodeField(node, 'bl_present_flag', data[ps + 3] & 1, ps + 3, 1);
        return true;
      }
      /* ---------------- fragments ---------------- */
      case 'mfhd': {
        readFull(br, ps, node);
        MA.nodeField(node, 'sequence_number', br.u32at(ps + 4), ps + 4, 4);
        P.fragCount++;
        return true;
      }
      case 'tfhd': parseTfhd(br, node, ps, pe, P); return true;
      case 'tfdt': {
        var f = readFull(br, ps, node);
        var t = f.version === 1 ? br.u64at(ps + 4) : br.u32at(ps + 4);
        MA.nodeField(node, 'baseMediaDecodeTime', String(t), ps + 4, f.version === 1 ? 8 : 4);
        if (tk) tk.baseMediaDecodeTime = t;
        if (P.fragmentTrak) P.fragmentTrak.baseMediaDecodeTime = t;
        return true;
      }
      case 'trun': parseTrun(br, node, ps, pe, P); return true;
      case 'trex': parseTrex(br, node, ps, pe, P); return true;
      case 'trep': parseTrep(br, node, ps, pe, P, depth); return true;
      case 'leva': parseLeva(br, node, ps, pe); return true;
      case 'assp': {
        readFull(br, ps, node);
        payloadFields(node, br, ps + 4, pe);
        return true;
      }
      case 'mehd': {
        var mf = readFull(br, ps, node);
        MA.nodeField(node, 'fragment_duration', String(mf.version === 1 ? br.u64at(ps + 4) : br.u32at(ps + 4)),
                     ps + 4, mf.version === 1 ? 8 : 4);
        return true;
      }
      case 'sidx': parseSidx(br, node, ps, pe); return true;
      case 'ssix': parseSsix(br, node, ps, pe); return true;
      case 'tfra': parseTfra(br, node, ps, pe); return true;
      case 'mfro': {
        readFull(br, ps, node);
        MA.nodeField(node, 'size', br.u32at(ps + 4), ps + 4, 4);
        return true;
      }
      case 'pssh': {
        var psshVersion = readFull(br, ps, node).version;
        MA.nodeField(node, 'system_ID', br.guid(ps + 4), ps + 4, 16);
        var psshPos = ps + 20, kidCount = 0;
        if (psshVersion > 0) {
          kidCount = entryCount(br.u32at(psshPos), psshPos, pe, 16, node, 'KID_count');
          MA.nodeField(node, 'KID_count', kidCount, psshPos, 4);
          psshPos += 4;
          for (var kid = 0; kid < kidCount; kid++) {
            if (kid < MAX_FIELD_ROWS) MA.nodeField(node, 'KID[' + kid + ']', hexBytes(br, psshPos, 16), psshPos, 16);
            psshPos += 16;
          }
        }
        var psshDataSize = br.u32at(psshPos);
        MA.nodeField(node, 'data_size', psshDataSize, psshPos, 4);
        MA.nodeField(node, 'data', Math.min(psshDataSize, Math.max(0, pe - psshPos - 4)) + ' bytes',
                     psshPos + 4, Math.max(0, pe - psshPos - 4));
        P.notes.push('File contains a Protection System Specific Header (DRM).');
        return true;
      }
      case 'schm': {
        readFull(br, ps, node);
        MA.nodeField(node, 'scheme_type', "'" + br.fourcc(ps + 4) + "'", ps + 4, 4);
        MA.nodeField(node, 'scheme_version', br.u32at(ps + 8), ps + 8, 4);
        return true;
      }
      case 'frma': {
        MA.nodeField(node, 'data_format', "'" + br.fourcc(ps) + "'", ps, 4);
        return true;
      }
      /* ---------------- HEIF / AVIF ---------------- */
      case 'pitm': {
        var pf = readFull(br, ps, node);
        P.primaryItem = pf.version === 0 ? br.u16at(ps + 4) : br.u32at(ps + 4);
        MA.nodeField(node, 'item_ID', P.primaryItem, ps + 4, pf.version === 0 ? 2 : 4);
        return true;
      }
      case 'ispe': {
        readFull(br, ps, node);
        var w = br.u32at(ps + 4), h = br.u32at(ps + 8);
        MA.nodeField(node, 'image_width', w, ps + 4, 4);
        MA.nodeField(node, 'image_height', h, ps + 8, 4);
        P.lastIspe = { width: w, height: h, node: node };
        return true;
      }
      case 'pixi': {
        readFull(br, ps, node);
        var nch = data[ps + 4];
        MA.nodeField(node, 'num_channels', nch, ps + 4, 1);
        var bits = [];
        for (var i = 0; i < nch && ps + 5 + i < pe; i++) bits.push(data[ps + 5 + i]);
        if (bits.length) MA.nodeField(node, 'bits_per_channel', bits.join(', '), ps + 5, bits.length);
        P.lastPixi = { channels: nch, bits: bits.join(', ') };
        return true;
      }
      case 'irot': {
        var angle = (data[ps] & 3) * 90;
        MA.nodeField(node, 'angle', angle + '°', ps, 1);
        P.lastIrot = angle;
        return true;
      }
      case 'imir': {
        MA.nodeField(node, 'reserved', data[ps] >> 1, ps, 1);
        var imirAxis = data[ps] & 1;
        MA.nodeField(node, 'axis', imirAxis, ps, 1);
        MA.nodeNote(node, imirAxis ? 'horizontal axis (top-bottom mirror)'
                                   : 'vertical axis (left-right mirror)');
        return true;
      }
      case 'auxC': {
        readFull(br, ps, node);
        var auxType = readCString(data, ps + 4, pe);
        MA.nodeField(node, 'aux_type', auxType || '(empty)', ps + 4, auxType.length + 1);
        var auxNext = ps + 5 + auxType.length;
        if (auxNext < pe) {
          var auxSub = readCString(data, auxNext, pe);
          MA.nodeField(node, 'aux_subtype', auxSub || '(empty)', auxNext, pe - auxNext);
        }
        return true;
      }
      case 'tols': {
        readFull(br, ps, node);
        MA.nodeField(node, 'target_ols_index', br.u16at(ps + 4), ps + 4, 2);
        return true;
      }
      case 'lhvC': parseLhvC(br, node, ps, pe); return true;
      case 'ipma': parseIpma(br, node, ps, pe, P); return true;
      case 'idat': {
        P.idatOffset = ps;
        MA.nodeField(node, 'data', (pe - ps) + ' bytes', ps, pe - ps);
        return true;
      }
      case 'iloc': parseIloc(br, node, ps, pe, P); return true;
      case 'iinf': parseIinf(br, node, ps, pe, P, depth); return true;
      case 'infe': parseInfe(br, node, ps, pe, P); return true;
      case 'xml ': case 'bxml': {
        readFull(br, ps, node);
        if (type === 'xml ') MA.nodeField(node, 'xml', readUtf8(data, ps + 4, pe), ps + 4, pe - ps - 4);
        else MA.nodeField(node, 'binary_xml', (pe - ps - 4) + ' bytes', ps + 4, pe - ps - 4);
        return true;
      }
      case 'vttC': case 'vlab': case 'sdp ': case 'uri ': {
        MA.nodeField(node, type === 'vttC' ? 'config' : type === 'vlab' ? 'source_label' : 'text',
                     readUtf8(data, ps, pe), ps, pe - ps);
        return true;
      }
      case 'trpy': case 'nump': case 'tpyl': {
        MA.nodeField(node, type === 'nump' ? 'packet_count' : 'byte_count', String(br.u64at(ps)), ps, 8);
        return true;
      }
      case 'npck': case 'totl': case 'dimm': case 'dmed': case 'drep':
      case 'tmin': case 'tmax': case 'pmax': case 'dmax':
      case 'tims': case 'tsro': case 'snro': case 'rssr': {
        MA.nodeField(node, 'value', br.u32at(ps), ps, 4);
        return true;
      }
      case 'maxr': {
        MA.nodeField(node, 'granularity', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'max_data_rate', br.u32at(ps + 4), ps + 4, 4);
        return true;
      }
      case 'payt': {
        MA.nodeField(node, 'payload_ID', br.u32at(ps), ps, 4);
        MA.nodeField(node, 'rtpmap', readCString(data, ps + 4, pe), ps + 4, pe - ps - 4);
        return true;
      }
      case 'mdat': return true;             // payload is media data, not structure
      case 'cmov':
        MA.nodeNote(node, 'Compressed movie header (cmov/dcom/cmvd); the ' +
          'compressed moov payload is shown but not decompressed.');
        return false;
      case 'free': case 'skip': case 'wide': case 'junk': return true;

      // A metadata item payload (the child of an ilst key such as "©nam").
      // It holds a typed value, never child boxes — descending here used to
      // produce a chain of bogus "boxes" read out of the value bytes.
      case 'data': {
        // version(8) + flags(24) holds the value type in the FLAGS field, so
        // the type is the low 24 bits — reading the top byte only ever yields
        // the (always 0) version and turned every item into "binary".
        var dataWord = br.u32at(ps);
        var valueType = dataWord & 0xffffff;
        MA.nodeField(node, 'version', (dataWord >>> 24) & 0xff, ps, 1);
        MA.nodeField(node, 'type', valueType + ' (' + (DATA_TYPES[valueType] || 'unknown') + ')',
                     ps + 1, 3);
        MA.nodeField(node, 'locale', br.u32at(ps + 4), ps + 4, 4);
        var vStart = ps + 8;
        var vLen = Math.max(0, pe - vStart);
        var key = P.lastIlstKey ? (META_KEYS[P.lastIlstKey] || P.lastIlstKey) : 'metadata';
        if ((P.lastIlstKey === 'trkn' || P.lastIlstKey === 'disk') && vLen >= 6) {
          var num = (data[vStart + 2] << 8) | data[vStart + 3];
          var of = (data[vStart + 4] << 8) | data[vStart + 5];
          var pair = num + (of ? ' of ' + of : '');
          MA.nodeField(node, 'value', pair, vStart, vLen);
          addMeta(P, key, pair);
        } else if (valueType === 1 && vLen > 0) {              // UTF-8 text
          var text = readUtf8(data, vStart, pe);
          MA.nodeField(node, 'value', text, vStart, vLen);
          addMeta(P, key, text);
        } else if (valueType === 2 && vLen > 1) {              // UTF-16 (big-endian)
          var u16 = '';
          for (var q = vStart; q + 1 < pe; q += 2) {
            var c = (data[q] << 8) | data[q + 1];
            if (!c) break;
            u16 += String.fromCharCode(c);
          }
          MA.nodeField(node, 'value', u16, vStart, vLen);
          addMeta(P, key, u16);
        } else if ((valueType === 21 || valueType === 22) && vLen >= 4) {   // signed/unsigned int
          MA.nodeField(node, 'value', String(br.u32at(vStart)), vStart, vLen);
          addMeta(P, key, String(br.u32at(vStart)));
        } else if ((valueType === 23 || valueType === 24) && vLen >= 4) {   // float32/float64
          var dv = new DataView(data.buffer, data.byteOffset + vStart, vLen);
          var fnum = valueType === 23 ? dv.getFloat32(0) : dv.getFloat64(0);
          MA.nodeField(node, 'value', String(fnum), vStart, vLen);
          addMeta(P, key, String(fnum));
        } else if (valueType === 13 || valueType === 14 || valueType === 12 ||
                   valueType === 27) {                     // JPEG/PNG/BMP/GIF cover art
          MA.nodeField(node, 'value', MA.formatSize(vLen) + ' ' +
                       (DATA_TYPES[valueType] || '') + ' image', vStart, vLen);
          addMeta(P, key, MA.formatSize(vLen) + ' image');
        } else {
          MA.nodeField(node, 'value', '<binary ' + vLen + ' bytes>', vStart, vLen);
          payloadFields(node, br, vStart, pe);          // ASCII + hex, both jumpable
        }
        return true;
      }
      case 'keys': parseKeys(br, node, ps, pe, P); return true;
      default:
        // QuickTime user-data atoms carry a 0xA9 lead byte (©nam, ©too …).
        if (type.charAt(0) === '\u00a9') {
          return parseQtUserData(br, type, node, ps, pe, P);
        }
        return false;
    }
  }

  /* ---------------------------------------------------------- full boxes */

  function parsePdin(br, node, ps, pe) {
    readFull(br, ps, node);
    var count = Math.floor((pe - ps - 4) / 8);
    for (var i = 0; i < Math.min(count, MAX_FIELD_ROWS); i++) {
      var p = ps + 4 + i * 8;
      MA.nodeField(node, 'entry[' + i + '].rate', br.u32at(p) + ' B/s', p, 4);
      MA.nodeField(node, 'entry[' + i + '].initial_delay', br.u32at(p + 4) + ' ms', p + 4, 4);
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more entries');
  }

  function parsePrft(br, node, ps, pe) {
    var f = readFull(br, ps, node);
    MA.nodeField(node, 'reference_track_ID', br.u32at(ps + 4), ps + 4, 4);
    MA.nodeField(node, 'ntp_timestamp', String(br.u64at(ps + 8)), ps + 8, 8);
    MA.nodeField(node, 'media_time', String(f.version === 1 ? br.u64at(ps + 16) : br.u32at(ps + 16)),
                 ps + 16, f.version === 1 ? 8 : 4);
  }

  function parseEmsg(br, node, ps, pe) {
    var f = readFull(br, ps, node), data = br.u8, p = ps + 4;
    var scheme, value, timescale, presentationTime, presentationDelta, duration, id;
    if (f.version === 0) {
      scheme = readCString(data, p, pe); p += scheme.length + 1;
      value = readCString(data, p, pe); p += value.length + 1;
      timescale = br.u32at(p);
      presentationDelta = br.u32at(p + 4);
      duration = br.u32at(p + 8);
      id = br.u32at(p + 12);
      p += 16;
    } else {
      timescale = br.u32at(p);
      presentationTime = br.u64at(p + 4);
      duration = br.u32at(p + 12);
      id = br.u32at(p + 16);
      p += 20;
      scheme = readCString(data, p, pe); p += scheme.length + 1;
      value = readCString(data, p, pe); p += value.length + 1;
    }
    MA.nodeField(node, 'scheme_id_uri', scheme, ps + 4, 0);
    MA.nodeField(node, 'value', value, ps + 4, 0);
    MA.nodeField(node, 'timescale', timescale, ps + 4, 0);
    if (f.version === 0) MA.nodeField(node, 'presentation_time_delta', presentationDelta, ps + 4, 0);
    else MA.nodeField(node, 'presentation_time', String(presentationTime), ps + 4, 0);
    MA.nodeField(node, 'event_duration', duration, ps + 4, 0);
    MA.nodeField(node, 'id', id, ps + 4, 0);
    MA.nodeField(node, 'message_data', (pe - p) + ' bytes', p, pe - p);
  }

  function parseTrep(br, node, ps, pe, P, depth) {
    readFull(br, ps, node);
    MA.nodeField(node, 'track_ID', br.u32at(ps + 4), ps + 4, 4);
    node.children = walkBoxes(br, ps + 8, pe, depth + 1, P, [], 'trep');
  }

  function parseLeva(br, node, ps, pe) {
    readFull(br, ps, node);
    var data = br.u8, count = data[ps + 4], p = ps + 5;
    MA.nodeField(node, 'level_count', count, ps + 4, 1);
    for (var i = 0; i < count && p + 5 <= pe; i++) {
      var trackId = br.u32at(p), assignment = data[p + 4];
      var assignmentType = assignment & 0x7f;
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'level[' + i + '].track_ID', trackId, p, 4);
        MA.nodeField(node, 'level[' + i + '].padding_flag', (assignment >> 7) & 1, p + 4, 1);
        MA.nodeField(node, 'level[' + i + '].assignment_type', assignmentType, p + 4, 1);
      }
      p += 5;
      if (assignmentType === 0 || assignmentType === 1) {
        if (p + 4 > pe) break;
        if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'level[' + i + '].grouping_type', "'" + br.fourcc(p) + "'", p, 4);
        p += 4;
        if (assignmentType === 1) {
          if (p + 4 > pe) break;
          if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'level[' + i + '].grouping_type_parameter', br.u32at(p), p, 4);
          p += 4;
        }
      } else if (assignmentType === 4) {
        if (p + 4 > pe) break;
        if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'level[' + i + '].sub_track_id', br.u32at(p), p, 4);
        p += 4;
      }
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more levels');
  }

  function parseMvhd(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    var creation, modification, timescale, duration;
    if (f.version === 1) {
      MA.nodeField(node, 'creation_time', String(br.u64at(p)), p, 8); creation = br.u64at(p); p += 8;
      MA.nodeField(node, 'modification_time', String(br.u64at(p)), p, 8); modification = br.u64at(p); p += 8;
      MA.nodeField(node, 'timescale', br.u32at(p), p, 4); timescale = br.u32at(p); p += 4;
      MA.nodeField(node, 'duration', String(br.u64at(p)), p, 8); duration = br.u64at(p); p += 8;
    } else {
      MA.nodeField(node, 'creation_time', br.u32at(p), p, 4); creation = br.u32at(p); p += 4;
      MA.nodeField(node, 'modification_time', br.u32at(p), p, 4); modification = br.u32at(p); p += 4;
      MA.nodeField(node, 'timescale', br.u32at(p), p, 4); timescale = br.u32at(p); p += 4;
      MA.nodeField(node, 'duration', br.u32at(p), p, 4); duration = br.u32at(p); p += 4;
    }
    var rate = br.u32at(p);
    MA.nodeField(node, 'rate', (rate / 65536).toFixed(3), p, 4); p += 4;
    MA.nodeField(node, 'volume', (br.u16at(p) / 256).toFixed(2), p, 2); p += 2;
    p += 2 + 8;                                    // reserved
    MA.nodeField(node, 'matrix', matrixString(br, p), p, 36); p += 36;
    p += 24;                                       // pre_defined
    MA.nodeField(node, 'next_track_ID', br.u32at(p), p, 4);

    if (timescale > 0) {
      MA.nodeField(node, 'duration (time)', MA.formatDuration(duration / timescale), ps, 0);
    }
    P.mvhd = { timescale: timescale, duration: duration,
               creation: creation, modification: modification };
  }

  function matrixString(br, p) {
    var m = [];
    for (var i = 0; i < 9; i++) m.push(br.u32at(p + i * 4));
    return '[' + m.join(' ') + ']';
  }

  function parseTkhd(br, node, ps, pe, tk) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    if (f.version === 1) {
      MA.nodeField(node, 'creation_time', String(br.u64at(p)), p, 8); p += 8;
      MA.nodeField(node, 'modification_time', String(br.u64at(p)), p, 8); p += 8;
    } else {
      MA.nodeField(node, 'creation_time', br.u32at(p), p, 4); p += 4;
      MA.nodeField(node, 'modification_time', br.u32at(p), p, 4); p += 4;
    }
    var trackId = br.u32at(p);
    MA.nodeField(node, 'track_ID', trackId, p, 4); p += 4;
    p += 4;                                        // reserved
    var duration = f.version === 1 ? br.u64at(p) : br.u32at(p);
    MA.nodeField(node, 'duration', String(duration), p, f.version === 1 ? 8 : 4);
    p += f.version === 1 ? 8 : 4;
    p += 8;                                        // reserved[2]
    var layer = br.u16at(p); MA.nodeField(node, 'layer', layer, p, 2); p += 2;
    var altGroup = br.u16at(p); MA.nodeField(node, 'alternate_group', altGroup, p, 2); p += 2;
    var volume = br.u16at(p);
    MA.nodeField(node, 'volume', (volume / 256).toFixed(2), p, 2); p += 2;
    p += 2;                                        // reserved
    MA.nodeField(node, 'matrix', matrixString(br, p), p, 36); p += 36;
    var tw = br.u32at(p) / 65536, th = br.u32at(p + 4) / 65536;
    MA.nodeField(node, 'width', tw.toFixed(2), p, 4);
    MA.nodeField(node, 'height', th.toFixed(2), p + 4, 4);

    var flags = f.flags;
    MA.nodeField(node, 'track_enabled', (flags & 1) ? 'yes' : 'no', ps + 1, 3);
    MA.nodeField(node, 'track_in_movie', (flags & 2) ? 'yes' : 'no', ps + 1, 3);
    MA.nodeField(node, 'track_in_preview', (flags & 4) ? 'yes' : 'no', ps + 1, 3);

    if (tk) tk.tkhd = {
      id: trackId, width: tw, height: th, duration: duration,
      layer: layer, alternateGroup: altGroup, volume: volume / 256,
      enabled: (flags & 1) === 1
    };
  }

  function parseMdhd(br, node, ps, pe, tk) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    if (f.version === 1) {
      MA.nodeField(node, 'creation_time', String(br.u64at(p)), p, 8); p += 8;
      MA.nodeField(node, 'modification_time', String(br.u64at(p)), p, 8); p += 8;
    } else {
      MA.nodeField(node, 'creation_time', br.u32at(p), p, 4); p += 4;
      MA.nodeField(node, 'modification_time', br.u32at(p), p, 4); p += 4;
    }
    var timescale = br.u32at(p);
    MA.nodeField(node, 'timescale', timescale, p, 4); p += 4;
    var duration = f.version === 1 ? br.u64at(p) : br.u32at(p);
    MA.nodeField(node, 'duration', String(duration), p, f.version === 1 ? 8 : 4);
    p += f.version === 1 ? 8 : 4;
    var langBits = br.u16at(p);
    var lang = String.fromCharCode(
      0x60 + ((langBits >> 10) & 0x1f),
      0x60 + ((langBits >> 5) & 0x1f),
      0x60 + (langBits & 0x1f));
    MA.nodeField(node, 'language', "'" + lang + "'", p, 2);
    p += 2;
    MA.nodeField(node, 'pre_defined', br.u16at(p), p, 2);
    if (timescale > 0) MA.nodeField(node, 'duration (time)', MA.formatDuration(duration / timescale), ps, 0);

    if (tk) tk.mdhd = { timescale: timescale, duration: duration, language: lang };
  }

  function parseHdlr(br, node, ps, pe, tk, P) {
    readFull(br, ps, node);
    MA.nodeField(node, 'pre_defined', br.u32at(ps + 4), ps + 4, 4);
    var handler = br.fourcc(ps + 8);
    var handlerDesc = META_HANDLERS[handler];
    MA.nodeField(node, 'handler_type', "'" + handler + "'" + (handlerDesc ? ' — ' + handlerDesc : ''),
                 ps + 8, 4);
    MA.nodeField(node, 'reserved', '0x' + MA.pad(br.u32at(ps + 12).toString(16), 8, '0'), ps + 12, 12);
    var nameBytes = pe - (ps + 24);
    var nm = nameBytes > 0 ? readCString(br.u8, ps + 24, pe) : '';
    if (nameBytes > 0) MA.nodeField(node, 'name', nm || '(empty)', ps + 24, nameBytes);
    if (tk) tk.hdlr = { handler: handler, name: nm };
    else P.metaHandler = handler;          // meta box handler ('pict' for HEIF)
  }

  /** Big-endian IEEE-754 double, as used by QuickTime SoundDescriptionV2. */
  function readF64BE(data, p) {
    if (p + 8 > data.length) return 0;
    var dv = new DataView(data.buffer, data.byteOffset + p, 8);
    return dv.getFloat64(0, false);
  }

  function readCString(data, start, end) {
    var s = '';
    for (var i = start; i < end && i < start + 256; i++) {
      if (data[i] === 0) break;
      s += data[i] >= 32 ? String.fromCharCode(data[i]) : '.';
    }
    return s;
  }

  function hexBytes(br, start, count) {
    var s = '';
    for (var i = 0; i < count; i++) s += MA.pad(br.u8at(start + i).toString(16), 2, '0');
    return '0x' + s.toUpperCase();
  }

  function parseElst(br, node, ps, pe, tk) {
    var f = readFull(br, ps, node);
    var count = entryCount(br.u32at(ps + 4), ps, pe, f.version === 1 ? 20 : 12, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps + 4, 4);
    var p = ps + 8;
    var entries = [];
    for (var i = 0; i < count; i++) {
      var segDur, mediaTime, rate;
      if (f.version === 1) {
        segDur = br.u64at(p); mediaTime = br.u64at(p + 8); rate = br.u32at(p + 16) / 65536; p += 20;
        // media_time is signed; -1 marks an empty edit.
        if (mediaTime > 0x7fffffffffffffff) mediaTime -= 0x10000000000000000;
      } else {
        segDur = br.u32at(p); mediaTime = br.u32at(p + 4) | 0; rate = br.u32at(p + 8) / 65536; p += 12;
      }
      entries.push({ segmentDuration: segDur, mediaTime: mediaTime, mediaRate: rate });
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'entry[' + i + '].segment_duration', String(segDur), p - (f.version === 1 ? 20 : 12), f.version === 1 ? 8 : 4);
        MA.nodeField(node, 'entry[' + i + '].media_time', String(mediaTime), p - (f.version === 1 ? 12 : 8), f.version === 1 ? 8 : 4);
      }
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more entries');
    if (tk) tk.elst = entries;
  }

  /** dref — a FullBox whose payload is entry_count followed by child boxes. */
  function parseDref(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var count = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps + 4, 4);
    var prevTrak = P.trak;
    P.trak = null;                       // url/urn entries belong to no track
    node.children = walkBoxes(br, ps + 8, pe, 0, P, [], 'dref');
    P.trak = prevTrak;
  }

  /**
   * keys — the mdta key table. Each entry is size(4) + namespace(4, 'mdta') +
   * a NUL-terminated UTF-8 key, and ilst items refer to entries by 1-based
   * index instead of by name.
   */
  function parseKeys(br, node, ps, pe, P) {
    readFull(br, ps, node);
    var count = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps + 4, 4);
    var p = ps + 8;
    P.metaKeys = [];
    for (var i = 0; i < count && p + 8 <= pe; i++) {
      var size = br.u32at(p);
      if (size < 8 || p + size > pe) break;
      var ns = br.fourcc(p + 4);
      var key = readUtf8(br.u8, p + 8, p + size);
      P.metaKeys.push(key);
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'key[' + i + ']',
                     key + (ns && ns !== 'mdta' ? "  ('" + ns + "' namespace)" : ''),
                     p, size);
      }
      p += size;
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more keys');
    node.name = 'Metadata Item Keys Box (' + count + ' keys)';
  }

  /** Summarise what a `meta` box turned out to be, after its children walked. */
  function annotateMeta(node) {
    var handler = null, items = -1, keyed = false;
    for (var i = 0; i < node.children.length; i++) {
      var c = node.children[i];
      if (c.code === 'hdlr') {
        for (var f = 0; f < c.fields.length; f++) {
          if (c.fields[f].name === 'handler_type') {
            handler = String(c.fields[f].value).replace(/'/g, '').split(' ')[0];
          }
        }
      } else if (c.code === 'ilst') {
        items = c.children.length;
      } else if (c.code === 'keys') {
        keyed = true;
      }
    }
    var bits = [];
    var desc = handler ? META_HANDLERS[handler] : '';
    if (desc) bits.push(desc);
    else if (handler) bits.push("'" + handler + "' metadata");
    if (items > 0) bits.push(items + (items === 1 ? ' item' : ' items'));
    if (keyed) bits.push('keyed');
    if (bits.length) MA.nodeNote(node, bits.join(' · '));
  }

  /** iinf — entry_count (16 or 32 bit) followed by infe boxes. */
  function parseIinf(br, node, ps, pe, P, depth) {
    var f = readFull(br, ps, node);
    var entrySize = f.version < 1 ? 2 : 4;
    var count = entrySize === 2 ? br.u16at(ps + 4) : br.u32at(ps + 4);
    count = entryCount(count, ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps + 4, entrySize);
    var prevTrak = P.trak;
    P.trak = null;
    node.children = walkBoxes(br, ps + 4 + entrySize, pe, depth + 1, P, [], 'iinf');
    P.trak = prevTrak;
  }

  /* ------------------------------------------------------- sample tables */

  function parseStts(br, node, ps, pe, tk) {
    readFull(br, ps, node);
    var n = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', n, ps + 4, 4);
    var p = ps + 8, arr = [], total = 0, guard = 0;
    for (var i = 0; i < n; i++) {
      var count = br.u32at(p), delta = br.u32at(p + 4);
      arr.push([count, delta]);
      total += count;
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'entry[' + i + '].sample_count', count, p, 4);
        MA.nodeField(node, 'entry[' + i + '].sample_delta', delta, p + 4, 4);
      }
      p += 8;
      if (++guard > 2000000) break;
    }
    if (n > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (n - MAX_FIELD_ROWS) + ' more entries');
    if (tk) { tk.samples.stts = arr; tk.samples.sttsTotal = total; }
  }

  function parseCtts(br, node, ps, pe, tk) {
    var f = readFull(br, ps, node);
    var n = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', n, ps + 4, 4);
    var p = ps + 8, arr = [];
    for (var i = 0; i < n; i++) {
      var count = br.u32at(p);
      var off = f.version === 0 ? br.u32at(p + 4) : (br.u32at(p + 4) | 0);
      arr.push([count, off]);
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'entry[' + i + '].sample_count', count, p, 4);
        MA.nodeField(node, 'entry[' + i + '].sample_offset', off, p + 4, 4);
      }
      p += 8;
    }
    if (n > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (n - MAX_FIELD_ROWS) + ' more entries');
    if (tk) tk.samples.ctts = arr;
  }

  function parseStsc(br, node, ps, pe, tk) {
    readFull(br, ps, node);
    var n = entryCount(br.u32at(ps + 4), ps, pe, 12, node, 'entry_count');
    MA.nodeField(node, 'entry_count', n, ps + 4, 4);
    var p = ps + 8, arr = [];
    for (var i = 0; i < n; i++) {
      var fc = br.u32at(p), spc = br.u32at(p + 4), sdi = br.u32at(p + 8);
      arr.push([fc, spc, sdi]);
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'entry[' + i + '].first_chunk', fc, p, 4);
        MA.nodeField(node, 'entry[' + i + '].samples_per_chunk', spc, p + 4, 4);
        MA.nodeField(node, 'entry[' + i + '].sample_description_index', sdi, p + 8, 4);
      }
      p += 12;
    }
    if (n > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (n - MAX_FIELD_ROWS) + ' more entries');
    if (tk) tk.samples.stsc = arr;
  }

  function parseStsz(br, node, ps, pe, tk, compact) {
    readFull(br, ps, node);
    if (compact) {
      MA.nodeField(node, 'reserved', br.u8at(ps + 4), ps + 4, 1);
      var fieldSize = br.u8at(ps + 5);
      MA.nodeField(node, 'field_size', fieldSize, ps + 5, 1);
      var nC = entryCount(br.u32at(ps + 6), ps, pe, Math.max(1, Math.ceil(fieldSize / 8)), node, 'sample_count');
      MA.nodeField(node, 'sample_count', nC, ps + 6, 4);
      var sizesC = [], acc = 0, bits = 0, pC = ps + 10, guardC = 0;
      while (sizesC.length < nC && pC < pe && ++guardC < 4000000) {
        acc = acc * 256 + br.u8at(pC++); bits += 8;
        while (bits >= fieldSize && sizesC.length < nC) {
          sizesC.push(Math.floor(acc / Math.pow(2, bits - fieldSize)) % Math.pow(2, fieldSize));
          bits -= fieldSize;
          acc = acc % Math.pow(2, bits);
        }
      }
      if (tk) tk.samples.sizes = sizesC;
      MA.nodeField(node, 'sample size entries', sizesC.slice(0, MAX_FIELD_ROWS).join(', '), ps + 10, Math.max(0, pC - ps - 10));
      if (sizesC.length > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (sizesC.length - MAX_FIELD_ROWS) + ' more entries');
      return;
    }
    var uniform = br.u32at(ps + 4);
    var n = entryCount(br.u32at(ps + 8), ps, pe, uniform === 0 ? 4 : 0, node, 'sample_count');
    MA.nodeField(node, 'sample_size', uniform === 0 ? '0 (per-sample table follows)' : uniform, ps + 4, 4);
    MA.nodeField(node, 'sample_count', n, ps + 8, 4);
    if (uniform !== 0) {
      if (tk) tk.samples.sizes = new Array(n).fill(uniform);
      return;
    }
    var sizes = new Array(n);
    for (var i = 0; i < n; i++) sizes[i] = br.u32at(ps + 12 + i * 4);
    if (tk) tk.samples.sizes = sizes;
    MA.nodeField(node, 'entry_size (first ' + Math.min(n, MAX_FIELD_ROWS) + ')',
                 sizes.slice(0, MAX_FIELD_ROWS).join(', '), ps + 12, Math.min(n, MAX_FIELD_ROWS) * 4);
    if (n > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (n - MAX_FIELD_ROWS) + ' more entries');
  }

  function parseChunkOffsets(br, node, ps, pe, tk, wide) {
    readFull(br, ps, node);
    var n = entryCount(br.u32at(ps + 4), ps, pe, wide ? 8 : 4, node, 'entry_count');
    MA.nodeField(node, 'entry_count', n, ps + 4, 4);
    var arr = new Array(n), p = ps + 8;
    for (var i = 0; i < n; i++) {
      arr[i] = wide ? br.u64at(p) : br.u32at(p);
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'chunk_offset[' + i + ']', MA.hex(arr[i], 8), p, wide ? 8 : 4);
      p += wide ? 8 : 4;
    }
    if (n > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (n - MAX_FIELD_ROWS) + ' more entries');
    if (tk) tk.samples.chunkOffsets = arr;
  }

  function parseStss(br, node, ps, pe, tk) {
    readFull(br, ps, node);
    var n = entryCount(br.u32at(ps + 4), ps, pe, 4, node, 'entry_count');
    MA.nodeField(node, 'entry_count', n, ps + 4, 4);
    var set = {}, p = ps + 8;
    for (var i = 0; i < n; i++) {
      var v = br.u32at(p);
      set[v] = 1;
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'sample_number[' + i + '] (1-based)', v, p, 4);
      p += 4;
    }
    if (n > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (n - MAX_FIELD_ROWS) + ' more entries');
    if (tk) tk.samples.stss = set;
  }

  function parseStsh(br, node, ps, pe) {
    readFull(br, ps, node);
    var n = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', n, ps + 4, 4);
    for (var i = 0; i < Math.min(n, MAX_FIELD_ROWS); i++) {
      MA.nodeField(node, 'entry[' + i + '].shadowed_sample_number', br.u32at(ps + 8 + i * 8), ps + 8 + i * 8, 4);
      MA.nodeField(node, 'entry[' + i + '].sync_sample_number', br.u32at(ps + 12 + i * 8), ps + 12 + i * 8, 4);
    }
  }

  function parseSdtp(br, node, ps, pe, tk) {
    readFull(br, ps, node);
    var count = Math.max(0, pe - ps - 4), shown = Math.min(count, MAX_FIELD_ROWS);
    MA.nodeField(node, 'sample_count (from stsz)', count, ps + 4, count);
    var isLeading = [], dependsOn = [], isDependedOn = [], hasRedundancy = [];
    for (var i = 0; i < count; i++) {
      var b = br.u8at(ps + 4 + i);
      isLeading.push((b >> 6) & 3);
      dependsOn.push((b >> 4) & 3);
      isDependedOn.push((b >> 2) & 3);
      hasRedundancy.push(b & 3);
    }
    if (count) {
      MA.nodeField(node, 'sample_depends_on (first ' + shown + ')',
                   dependsOn.slice(0, shown).join(','), ps + 4, count);
    }
    if (count > shown) MA.nodeNote(node, '… ' + (count - shown) + ' more samples');
    if (tk) tk.samples.sdtp = { isLeading: isLeading, dependsOn: dependsOn,
                                isDependedOn: isDependedOn, hasRedundancy: hasRedundancy };
  }

  function parseSbgp(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    MA.nodeField(node, 'grouping_type', "'" + br.fourcc(p) + "'", p, 4); p += 4;
    if (f.version === 1) {
      MA.nodeField(node, 'grouping_type_parameter', br.u32at(p), p, 4); p += 4;
    }
    var count = entryCount(br.u32at(p), p, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, p, 4); p += 4;
    for (var i = 0; i < count; i++) {
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'entry[' + i + '].sample_count', br.u32at(p), p, 4);
        MA.nodeField(node, 'entry[' + i + '].group_description_index', br.u32at(p + 4), p + 4, 4);
      }
      p += 8;
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more entries');
  }

  function parseSgpd(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    MA.nodeField(node, 'grouping_type', "'" + br.fourcc(p) + "'", p, 4); p += 4;
    var defaultLength = 0;
    if (f.version >= 1) {
      defaultLength = br.u32at(p);
      MA.nodeField(node, 'default_length', defaultLength, p, 4); p += 4;
    }
    if (f.version >= 2) {
      MA.nodeField(node, 'default_sample_description_index', br.u32at(p), p, 4); p += 4;
    }
    var count = br.u32at(p);
    MA.nodeField(node, 'entry_count', count, p, 4); p += 4;
    if (f.version === 0) {
      payloadFields(node, br, p, pe);
      MA.nodeNote(node, 'Version 0 description sizes depend on the grouping type.');
      return;
    }
    count = entryCount(count, p, pe, defaultLength || 4, node, 'entry_count');
    for (var i = 0; i < count && p < pe; i++) {
      var length = defaultLength;
      if (!length) {
        length = br.u32at(p);
        if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'entry[' + i + '].description_length', length, p, 4);
        p += 4;
      }
      length = Math.min(length, pe - p);
      if (i < MAX_FIELD_ROWS) {
        if (length === 2 && (br.fourcc(ps + 4) === 'roll' || br.fourcc(ps + 4) === 'prol')) {
          var distance = br.u16at(p); if (distance >= 0x8000) distance -= 0x10000;
          MA.nodeField(node, 'entry[' + i + '].roll_distance', distance, p, 2);
        } else {
          MA.nodeField(node, 'entry[' + i + '].description', length + ' bytes', p, length);
        }
      }
      p += length;
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more entries');
  }

  function parseSaiz(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    if (f.flags & 1) {
      MA.nodeField(node, 'aux_info_type', "'" + br.fourcc(p) + "'", p, 4);
      MA.nodeField(node, 'aux_info_type_parameter', br.u32at(p + 4), p + 4, 4);
      p += 8;
    }
    var defaultSize = br.u8at(p);
    MA.nodeField(node, 'default_sample_info_size', defaultSize, p, 1);
    var count = br.u32at(p + 1);
    MA.nodeField(node, 'sample_count', count, p + 1, 4);
    p += 5;
    if (!defaultSize) {
      count = entryCount(count, p, pe, 1, node, 'sample_count');
      var sizes = [];
      for (var i = 0; i < count; i++) sizes.push(br.u8at(p + i));
      MA.nodeField(node, 'sample_info_sizes (first ' + Math.min(count, MAX_FIELD_ROWS) + ')',
                   sizes.slice(0, MAX_FIELD_ROWS).join(', '), p, count);
      if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more sizes');
    }
  }

  function parseSaio(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    if (f.flags & 1) {
      MA.nodeField(node, 'aux_info_type', "'" + br.fourcc(p) + "'", p, 4);
      MA.nodeField(node, 'aux_info_type_parameter', br.u32at(p + 4), p + 4, 4);
      p += 8;
    }
    var width = f.version === 0 ? 4 : 8;
    var count = entryCount(br.u32at(p), p, pe, width, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, p, 4); p += 4;
    for (var i = 0; i < count; i++) {
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'offset[' + i + ']', String(width === 4 ? br.u32at(p) : br.u64at(p)), p, width);
      p += width;
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more offsets');
  }

  function parseSubs(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    var count = entryCount(br.u32at(p), p, pe, 6, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, p, 4); p += 4;
    var sizeWidth = f.version === 1 ? 4 : 2;
    for (var i = 0; i < count && p + 6 <= pe; i++) {
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'entry[' + i + '].sample_delta', br.u32at(p), p, 4);
      var subCount = br.u16at(p + 4);
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'entry[' + i + '].subsample_count', subCount, p + 4, 2);
      p += 6;
      for (var j = 0; j < subCount && p + sizeWidth + 6 <= pe; j++) {
        var subSize = sizeWidth === 4 ? br.u32at(p) : br.u16at(p);
        if (i < MAX_FIELD_ROWS && j < MAX_FIELD_ROWS) {
          MA.nodeField(node, 'entry[' + i + '].subsample[' + j + '].size', subSize, p, sizeWidth);
          MA.nodeField(node, 'entry[' + i + '].subsample[' + j + '].priority', br.u8at(p + sizeWidth), p + sizeWidth, 1);
          MA.nodeField(node, 'entry[' + i + '].subsample[' + j + '].discardable', br.u8at(p + sizeWidth + 1), p + sizeWidth + 1, 1);
          MA.nodeField(node, 'entry[' + i + '].subsample[' + j + '].reserved', br.u32at(p + sizeWidth + 2), p + sizeWidth + 2, 4);
        }
        p += sizeWidth + 6;
      }
    }
  }

  function parsePadb(br, node, ps, pe) {
    readFull(br, ps, node);
    var count = br.u32at(ps + 4);
    MA.nodeField(node, 'sample_count', count, ps + 4, 4);
    var max = Math.min(count, Math.max(0, (pe - ps - 8) * 2)), values = [];
    for (var i = 0; i < max; i++) {
      var b = br.u8at(ps + 8 + (i >> 1));
      values.push(i & 1 ? b & 7 : (b >> 4) & 7);
    }
    MA.nodeField(node, 'pad_bits (first ' + Math.min(max, MAX_FIELD_ROWS) + ')',
                 values.slice(0, MAX_FIELD_ROWS).join(', '), ps + 8, Math.ceil(max / 2));
    if (max < count) MA.nodeNote(node, 'Padding table truncated: declared ' + count + ', decoded ' + max + '.');
  }

  function parseStdp(br, node, ps, pe) {
    readFull(br, ps, node);
    var count = Math.floor((pe - ps - 4) / 2), priorities = [];
    for (var i = 0; i < count; i++) priorities.push(br.u16at(ps + 4 + i * 2));
    MA.nodeField(node, 'sample_count', count, ps + 4, 0);
    MA.nodeField(node, 'priority (first ' + Math.min(count, MAX_FIELD_ROWS) + ')',
                 priorities.slice(0, MAX_FIELD_ROWS).join(', '), ps + 4, count * 2);
  }

  function parseStsl(br, node, ps, pe) {
    readFull(br, ps, node);
    var data = br.u8;
    MA.nodeField(node, 'reserved', data[ps + 4], ps + 4, 1);
    MA.nodeField(node, 'constraint_flag', (data[ps + 5] >> 7) & 1, ps + 5, 1);
    MA.nodeField(node, 'scale_method', data[ps + 5] & 0x7f, ps + 5, 1);
    var centerX = br.u16at(ps + 6), centerY = br.u16at(ps + 8);
    MA.nodeField(node, 'display_center_x', centerX >= 0x8000 ? centerX - 0x10000 : centerX, ps + 6, 2);
    MA.nodeField(node, 'display_center_y', centerY >= 0x8000 ? centerY - 0x10000 : centerY, ps + 8, 2);
    MA.nodeField(node, 'scale_numerator', br.u32at(ps + 10), ps + 10, 4);
    MA.nodeField(node, 'scale_denominator', br.u32at(ps + 14), ps + 14, 4);
  }

  function parseCslg(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    var count = f.version === 0 ? br.u32at(p) : 1;
    if (f.version === 0) {
      MA.nodeField(node, 'entry_count', count, p, 4); p += 4;
    }
    count = entryCount(count, p, pe, 20, node, 'entry_count');
    for (var i = 0; i < count && p + 20 <= pe; i++) {
      var labels = ['compositionToDTSShift', 'leastDecodeToDisplayDelta',
                    'greatestDecodeToDisplayDelta', 'compositionStartTime', 'compositionEndTime'];
      for (var k = 0; k < labels.length; k++) {
        if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'entry[' + i + '].' + labels[k], br.u32at(p) | 0, p, 4);
        p += 4;
      }
    }
  }

  /* ------------------------------------------------------- sample entries */

  function annotateStsd(br, node, ps, pe, P, depth) {
    readFull(br, ps, node);
    var count = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps + 4, 4);
    node.children = [];
    var q = ps + 8;

    for (var i = 0; i < count && q + 8 <= pe; i++) {
      var entryStart = q;
      var entrySize = br.u32at(q);
      var entryType = br.fourcc(q + 4);
      if (entrySize < 8 || entryStart + entrySize > pe) break;
      var entryEnd = entryStart + entrySize;

      var en = MA.makeNode('entry', entryType,
        (CODEC_NAME[entryType] || entryType) + ' SampleEntry', entryStart, entrySize);
      MA.nodeField(en, 'size', entrySize + ' B', entryStart, 4);
      MA.nodeField(en, 'type', "'" + entryType + "'", entryStart + 4, 4);

      var p = entryStart + 8;
      var tk = P.trak;

      if (VISUAL_ENTRIES[entryType] || IMAGE_ENTRIES[entryType]) {
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;
        p += 16;                                   // pre_defined / reserved
        var width = br.u16at(p), height = br.u16at(p + 2);
        MA.nodeField(en, 'width', width, p, 2);
        MA.nodeField(en, 'height', height, p + 2, 2);
        p += 4;
        MA.nodeField(en, 'horizresolution', (br.u32at(p) / 65536).toFixed(2) + ' dpi', p, 4); p += 4;
        MA.nodeField(en, 'vertresolution', (br.u32at(p) / 65536).toFixed(2) + ' dpi', p, 4); p += 4;
        p += 4;                                    // reserved
        MA.nodeField(en, 'frame_count', br.u16at(p), p, 2); p += 2;
        var compressor = readCString(br.u8, p, p + 32);
        MA.nodeField(en, 'compressorname', compressor || '(empty)', p, 32); p += 32;
        MA.nodeField(en, 'depth', '0x' + MA.pad(br.u16at(p).toString(16), 4, '0'), p, 2); p += 2;
        MA.nodeField(en, 'pre_defined', br.u16at(p), p, 2); p += 2;

        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.width = width; tk.config.height = height;
          tk.config.compressor = compressor;
          tk.config.kind = 'video';
        }
      } else if (AUDIO_ENTRIES[entryType]) {
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;
        p += 8;                                    // reserved
        var channels = br.u16at(p);
        var sampleSize = br.u16at(p + 2);
        MA.nodeField(en, 'channelcount', channels, p, 2);
        MA.nodeField(en, 'samplesize', sampleSize + ' bits', p + 2, 2);
        p += 4;
        p += 4;                                    // pre_defined + reserved
        var rate = br.u32at(p) / 65536;
        MA.nodeField(en, 'samplerate', MA.formatHz(rate), p, 4); p += 4;

        // QuickTime sound descriptions add version/revision/vendor (8 bytes)
        // and, for versions 1 and 2, more fields before the child boxes. In
        // plain ISO BMFF the very next bytes are already a child box header,
        // so only take the QuickTime branch when they are not — otherwise an
        // esds box size would be eaten as a version field.
        var nextSize = br.u32at(p);
        var nextType = br.fourcc(p + 4);
        var looksLikeBox = nextSize >= 8 && p + nextSize <= entryEnd &&
                           /^[\x20-\x7e]{4}$/.test(nextType);
        if (!looksLikeBox && p + 8 <= entryEnd) {
          var qtVersion = br.u16at(p);
          if (qtVersion === 0 || qtVersion === 1 || qtVersion === 2) {
            MA.nodeField(en, 'version', qtVersion, p, 2);
            MA.nodeField(en, 'revision_level', br.u16at(p + 2), p + 2, 2);
            MA.nodeField(en, 'vendor', '0x' +
              MA.pad(br.u32at(p + 4).toString(16), 8, '0'), p + 4, 4);
            p += 8;
            if (qtVersion === 1 && p + 16 <= entryEnd) {
              MA.nodeField(en, 'samplesPerPacket', br.u32at(p), p, 4);
              MA.nodeField(en, 'bytesPerPacket', br.u32at(p + 4), p + 4, 4);
              MA.nodeField(en, 'bytesPerFrame', br.u32at(p + 8), p + 8, 4);
              MA.nodeField(en, 'bytesPerSample', br.u32at(p + 12), p + 12, 4);
              p += 16;
            } else if (qtVersion === 2 && p + 48 <= entryEnd) {
              MA.nodeField(en, 'sizeOfStructOnly', br.u32at(p + 12), p + 12, 4);
              MA.nodeField(en, 'audioSampleRate',
                readF64BE(data, p + 16).toFixed(3) + ' Hz', p + 16, 8);
              MA.nodeField(en, 'numAudioChannels', br.u32at(p + 24), p + 24, 4);
              MA.nodeField(en, 'constBitsPerChannel', br.u32at(p + 32), p + 32, 4);
              MA.nodeField(en, 'formatSpecificFlags', '0x' +
                MA.pad(br.u32at(p + 36).toString(16), 8, '0'), p + 36, 4);
              MA.nodeField(en, 'constBytesPerAudioPacket', br.u32at(p + 40), p + 40, 4);
              MA.nodeField(en, 'constLPCMFramesPerAudioPacket', br.u32at(p + 44), p + 44, 4);
              p += 48;
            }
          }
        }
        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.channels = channels;
          tk.config.sampleSize = sampleSize;
          tk.config.sampleRate = rate;
          tk.config.kind = 'audio';
        }
      } else if (HINT_ENTRIES[entryType]) {
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;
        if (p + 8 <= entryEnd) {
          MA.nodeField(en, 'hinttrackversion', br.u16at(p), p, 2);
          MA.nodeField(en, 'highestcompatibleversion', br.u16at(p + 2), p + 2, 2);
          MA.nodeField(en, 'maxpacketsize', br.u32at(p + 4), p + 4, 4);
          p += 8;
        }
        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.kind = 'hint';
        }
      } else if (entryType === 'text') {
        // QuickTime TextDescription (distinct from the ISO/3GPP tx3g entry).
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;
        if (p + 43 <= entryEnd) {
          MA.nodeField(en, 'display_flags', '0x' + MA.pad(br.u32at(p).toString(16), 8, '0'), p, 4); p += 4;
          MA.nodeField(en, 'text_justification', br.u32at(p) | 0, p, 4); p += 4;
          MA.nodeField(en, 'background_color', [br.u16at(p), br.u16at(p + 2), br.u16at(p + 4)].join(', '), p, 6); p += 6;
          var textRect = [];
          for (var ri = 0; ri < 4; ri++) textRect.push((br.u16at(p + ri * 2) << 16) >> 16);
          MA.nodeField(en, 'default_text_box', textRect.join(', '), p, 8); p += 8;
          MA.nodeField(en, 'reserved', hexBytes(br, p, 8), p, 8); p += 8;
          MA.nodeField(en, 'font_number', br.u16at(p), p, 2); p += 2;
          MA.nodeField(en, 'font_face', br.u16at(p), p, 2); p += 2;
          MA.nodeField(en, 'reserved2', br.u8at(p), p, 1); p += 1;
          MA.nodeField(en, 'reserved3', br.u16at(p), p, 2); p += 2;
          MA.nodeField(en, 'foreground_color', [br.u16at(p), br.u16at(p + 2), br.u16at(p + 4)].join(', '), p, 6); p += 6;
          if (p < entryEnd) {
            var fontNameLength = br.u8at(p);
            var fontNameEnd = Math.min(entryEnd, p + 1 + fontNameLength);
            MA.nodeField(en, 'text_name', readUtf8(br.u8, p + 1, fontNameEnd) || '(empty)', p, fontNameEnd - p);
            p = fontNameEnd;
          }
        } else {
          payloadFields(en, br, p, entryEnd);
          p = entryEnd;
        }
        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.kind = 'subtitle';
        }
      } else if (entryType === 'tx3g') {
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;
        MA.nodeField(en, 'display_flags', '0x' + MA.pad(br.u32at(p).toString(16), 8, '0'), p, 4); p += 4;
        MA.nodeField(en, 'justification',
                     ((br.u8at(p) << 24) >> 24) + ' / ' + ((br.u8at(p + 1) << 24) >> 24), p, 2); p += 2;
        MA.nodeField(en, 'background_color_rgba', hexBytes(br, p, 4), p, 4); p += 4;
        MA.nodeField(en, 'default_text_box',
                     [br.u16at(p), br.u16at(p + 2), br.u16at(p + 4), br.u16at(p + 6)].join(', '), p, 8); p += 8;
        MA.nodeField(en, 'style.start_char', br.u16at(p), p, 2);
        MA.nodeField(en, 'style.end_char', br.u16at(p + 2), p + 2, 2);
        MA.nodeField(en, 'style.font_ID', br.u16at(p + 4), p + 4, 2);
        MA.nodeField(en, 'style.face_style_flags', br.u8at(p + 6), p + 6, 1);
        MA.nodeField(en, 'style.font_size', br.u8at(p + 7), p + 7, 1);
        MA.nodeField(en, 'style.text_color_rgba', hexBytes(br, p + 8, 4), p + 8, 4);
        p += 12;
        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.kind = 'subtitle';
        }
      } else if (entryType === 'wvtt' || entryType === 'stpp' || entryType === 'stxt' ||
                 entryType === 'metx' || entryType === 'mett' || entryType === 'sbtt') {
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;

        /* Every text/metadata entry is SampleEntry followed by NUL-terminated
         * strings; only the count differs per fourcc. */
        var textFields = entryType === 'stpp'
          ? ['namespace', 'schema_location', 'auxiliary_mime_types']
          : entryType === 'wvtt' ? []
          : entryType === 'metx'
            ? ['content_encoding', 'namespace', 'schema_location', 'auxiliary_mime_types']
            : ['content_encoding', 'mime_format'];
        textFields.forEach(function (name) {
          if (p >= entryEnd) return;
          var s = readCString(br.u8, p, entryEnd);
          MA.nodeField(en, name, s || '(empty)', p, s.length + 1);
          p += s.length + 1;
          if (name === 'mime_format' && tk) tk.config.mimeType = s;
        });
        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.kind = 'subtitle';
        }
      } else {
        p += 6;
        MA.nodeField(en, 'data_reference_index', br.u16at(p), p, 2); p += 2;
        if (tk) {
          tk.config.codecType = tk.config.codecType || entryType;
          tk.config.kind = SUBTITLE_ENTRIES[entryType] ? 'subtitle' : 'other';
        }
      }

      // Child boxes of the sample entry (avcC, hvcC, esds, pasp, colr, sinf …).
      // For unrecognised entries the payload is not necessarily a box chain
      // (raw video such as j420, vendor sound descriptions), so verify first.
      var knownEntry = VISUAL_ENTRIES[entryType] || IMAGE_ENTRIES[entryType] ||
                       AUDIO_ENTRIES[entryType] || HINT_ENTRIES[entryType] ||
                       entryType === 'tx3g' || entryType === 'text' || entryType === 'wvtt' || entryType === 'stpp' ||
                       entryType === 'stxt' || entryType === 'metx' || entryType === 'mett' ||
                       entryType === 'sbtt';
      if (p + 8 <= entryEnd && (knownEntry || isBoxChain(br, p, entryEnd))) {
        en.children = walkBoxes(br, p, entryEnd, depth + 1, P, [], entryType);
      }
      if (tk) tk.stsdNode = en;
      node.children.push(en);
      q = entryStart + entrySize;
    }
  }

  /* ---------------------------------------------- codec configuration boxes */

  /* ------------------------------------------------ systems / CENC / FEC */

  var DESCR_TAGS = {
    0x01: 1, 0x03: 1, 0x04: 1, 0x05: 1, 0x06: 1, 0x0e: 1, 0x0f: 1, 0x10: 1
  };

  /** True when [p, end) is a well-formed MPEG-4 descriptor chain. */
  function looksLikeDescriptors(br, p, end) {
    if (p >= end) return true;                 // only the profile bytes remain
    var data = br.u8, guard = 0;
    while (p < end && guard++ < 16) {
      if (!DESCR_TAGS[data[p]]) return false;
      var len = 0, used = 0, b;
      p++;
      do {
        b = data[p++]; len = (len << 7) | (b & 0x7f); used++;
      } while (p < end && (b & 0x80) && used < 4);
      p += len;
      if (p > end) return false;
    }
    return true;
  }

  /**
   * L-HEVCDecoderConfigurationRecord ('lhvC', ISO/IEC 14496-15 §8.3.3.3):
   * a reduced hvcC header followed by the same parameter-set array layout.
   */
  function parseLhvC(br, node, ps, pe) {
    var data = br.u8;
    var p = ps;
    if (p + 6 > pe) return;
    MA.nodeField(node, 'configurationVersion', data[p], p, 1); p += 1;
    var seg = br.u16at(p);
    MA.nodeField(node, 'reserved', seg >> 12, p, 2);
    MA.nodeField(node, 'min_spatial_segmentation_idc', seg & 0x0fff, p, 2); p += 2;
    MA.nodeField(node, 'reserved', data[p] >> 2, p, 1);
    MA.nodeField(node, 'parallelismType', data[p] & 3, p, 1); p += 1;
    MA.nodeField(node, 'reserved', data[p] >> 2, p, 1);
    MA.nodeField(node, 'nal_unit_size', (data[p] & 3) + 1, p, 1); p += 1;
    var numArrays = data[p];
    MA.nodeField(node, 'numOfArrays', numArrays, p, 1); p += 1;
    for (var i = 0; i < numArrays && p + 3 <= pe; i++) {
      var head = data[p];
      MA.nodeField(node, 'array[' + i + '].array_completeness', head >> 7, p, 1);
      MA.nodeField(node, 'array[' + i + '].NAL_unit_type', head & 0x3f, p, 1);
      p += 1;
      var count = br.u16at(p);
      MA.nodeField(node, 'array[' + i + '].numNalus', count, p, 2);
      p += 2;
      for (var j = 0; j < count && p + 2 <= pe; j++) {
        var len = br.u16at(p);
        MA.nodeField(node, 'array[' + i + '].nalUnitLength[' + j + ']', len, p, 2);
        p += 2;
        if (p + len > pe) return;
        p += len;
      }
    }
  }

  function parseIods(br, node, ps, pe) {
    readFull(br, ps, node);
    var data = br.u8;
    var TAG = {
      0x01: 'ObjectDescriptor', 0x10: 'InitialObjectDescriptor',
      0x03: 'ES_Descriptor', 0x0e: 'ES_ID_Inc', 0x0f: 'ES_ID_Ref'
    };
    function descrLength(p, end) {
      var len = 0, used = 0, b;
      while (p < end && used < 4) {
        b = data[p++]; len = (len << 7) | (b & 0x7f); used++;
        if (!(b & 0x80)) break;
      }
      return { len: len, next: p };
    }

    var p = ps + 4, guard = 0;
    while (p + 2 <= pe && ++guard < 32) {
      var tag = data[p];
      var r = descrLength(p + 1, pe);
      var start = r.next, end = Math.min(pe, start + r.len);
      if (tag === 0x01 || tag === 0x10) {
        if (start + 2 > end) break;
        var word = br.u16at(start);
        MA.nodeField(node, TAG[tag] + '.objectDescriptorID', word >> 6, start, 2);
        MA.nodeField(node, TAG[tag] + '.URL_Flag', (word >> 5) & 1, start, 2);
        var q = start + 2;
        if (tag === 0x10) {
          var inline = (word >> 4) & 1;
          MA.nodeField(node, 'includeInlineProfileLevelFlag', inline, start, 2);
          /* Real-world iods files (including every MP4RA conformance sample)
           * always carry the five profile bytes even when the flag is clear,
           * so accept them when the remainder still looks like descriptors. */
          var useProfiles = inline === 1 || looksLikeDescriptors(br, q + 5, end);
          if (useProfiles && q + 5 <= end) {
            MA.nodeField(node, 'OD_profileLevel', data[q], q, 1);
            MA.nodeField(node, 'scene_profileLevel', data[q + 1], q + 1, 1);
            MA.nodeField(node, 'audio_profileLevel', data[q + 2], q + 2, 1);
            MA.nodeField(node, 'video_profileLevel', data[q + 3], q + 3, 1);
            MA.nodeField(node, 'graphics_profileLevel', data[q + 4], q + 4, 1);
            q += 5;
          }
        }
        if ((word >> 5) & 1 && q < end) {          // URL_Flag
          var urlLen = data[q++];
          MA.nodeField(node, 'URL', readUtf8(data, q, q + urlLen), q, urlLen);
          q += urlLen;
        }
        p = q;
        continue;
      }
      if (tag === 0x0e && start + 4 <= end) {
        MA.nodeField(node, 'ES_ID_Inc.track_ID', br.u32at(start), start, 4);
        p = end; continue;
      }
      if (tag === 0x0f && start + 2 <= end) {
        MA.nodeField(node, 'ES_ID_Ref.track_ID', br.u16at(start), start, 2);
        p = end; continue;
      }
      if (tag === 0x03 && start + 2 <= end) {
        MA.nodeField(node, 'ES_Descriptor.ES_ID', br.u16at(start), start, 2);
        p = start + 3; continue;                    // header, then nested descriptors
      }
      p = end;
    }
  }

  function parseTenc(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    MA.nodeField(node, 'reserved', br.u8at(p), p, 1); p += 1;
    if (f.version === 0) {
      MA.nodeField(node, 'reserved', br.u8at(p), p, 1); p += 1;
    } else {
      var cbs = br.u8at(p);
      MA.nodeField(node, 'default_crypt_byte_block', cbs >> 4, p, 1);
      MA.nodeField(node, 'default_skip_byte_block', cbs & 0xf, p, 1);
      p += 1;
    }
    if (p + 2 > pe) return;
    var isProtected = br.u8at(p);
    var ivSize = br.u8at(p + 1);
    MA.nodeField(node, 'default_isProtected', isProtected, p, 1);
    MA.nodeField(node, 'default_Per_Sample_IV_Size', ivSize, p + 1, 1);
    p += 2;
    if (p + 16 <= pe) {
      MA.nodeField(node, 'default_KID', hexBytes(br, p, 16), p, 16);
      p += 16;
    }
    if (isProtected === 1 && ivSize === 0 && p < pe) {
      var civ = br.u8at(p);
      MA.nodeField(node, 'default_constant_IV_size', civ, p, 1);
      if (p + 1 + civ <= pe) {
        MA.nodeField(node, 'default_constant_IV', hexBytes(br, p + 1, civ), p + 1, civ);
      }
    }
    P.cencIvSize = ivSize;                          // 0 → constant IV, no per-sample IV
  }

  function parseSenc(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var count = entryCount(br.u32at(ps + 4), ps, pe, 8, node, 'sample_count');
    MA.nodeField(node, 'sample_count', count, ps + 4, 4);
    var hasSub = (f.flags & 0x2) !== 0;
    MA.nodeField(node, 'subsample_encryption', hasSub ? 'yes' : 'no', ps, 1);

    var ivSize = P.cencIvSize;
    if (ivSize == null) {
      MA.nodeNote(node, 'No tenc box seen: IV size unknown, samples not decoded');
      return;
    }
    var p = ps + 8;
    for (var i = 0; i < count; i++) {
      if (p + ivSize > pe) break;
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'sample[' + i + '].IV',
                     ivSize ? hexBytes(br, p, ivSize) : '(constant IV)', p, ivSize);
      }
      p += ivSize;
      if (!hasSub) continue;
      if (p + 2 > pe) break;
      var sub = br.u16at(p);
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'sample[' + i + '].subsample_count', sub, p, 2);
      p += 2;
      if (p + sub * 6 > pe) break;
      if (i === 0) {
        for (var j = 0; j < Math.min(sub, MAX_FIELD_ROWS); j++) {
          MA.nodeField(node, 'subsample[' + j + '].clear_bytes', br.u16at(p + j * 6), p + j * 6, 2);
          MA.nodeField(node, 'subsample[' + j + '].encrypted_bytes', br.u32at(p + j * 6 + 2), p + j * 6 + 2, 4);
        }
      }
      p += sub * 6;
    }
    if (count > MAX_FIELD_ROWS) {
      MA.nodeNote(node, 'Showing the first ' + MAX_FIELD_ROWS + ' of ' + count + ' samples');
    }
  }

  function parseFtab(br, node, ps, pe) {
    var count = entryCount(br.u16at(ps), ps, pe, 3, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps, 2);
    var p = ps + 2;
    for (var i = 0; i < count && p + 3 <= pe; i++) {
      var fontId = br.u16at(p);
      var nameLen = br.u8at(p + 2);
      if (p + 3 + nameLen > pe) break;
      MA.nodeField(node, 'font[' + i + '].font_ID', fontId, p, 2);
      MA.nodeField(node, 'font[' + i + '].font_name', readUtf8(br.u8, p + 3, p + 3 + nameLen), p + 3, nameLen);
      p += 3 + nameLen;
    }
  }

  function parseSegr(br, node, ps, pe) {
    var groups = entryCount(br.u16at(ps), ps, pe, 2, node, 'num_session_groups');
    MA.nodeField(node, 'num_session_groups', groups, ps, 2);
    var p = ps + 2;
    for (var i = 0; i < groups && p + 1 <= pe; i++) {
      var ec = br.u8at(p);
      MA.nodeField(node, 'group[' + i + '].entry_count', ec, p, 1);
      p += 1;
      var ids = [];
      for (var g = 0; g < ec && p + 4 <= pe; g++, p += 4) ids.push(br.u32at(p));
      if (ids.length) MA.nodeField(node, 'group[' + i + '].group_IDs', ids.join(', '), p - ids.length * 4, ids.length * 4);
      if (p + 2 > pe) break;
      var chans = br.u16at(p);
      MA.nodeField(node, 'group[' + i + '].num_channels', chans, p, 2);
      p += 2;
      var tracks = [];
      for (var c = 0; c < chans && p + 4 <= pe; c++, p += 4) tracks.push(br.u32at(p));
      if (tracks.length) MA.nodeField(node, 'group[' + i + '].hint_track_IDs', tracks.join(', '), p - tracks.length * 4, tracks.length * 4);
    }
  }

  function parseFpar(br, node, ps, pe) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    var idSize = f.version === 0 ? 2 : 4;
    if (p + idSize + 15 > pe) return;
    MA.nodeField(node, 'item_ID', idSize === 2 ? br.u16at(p) : br.u32at(p), p, idSize); p += idSize;
    MA.nodeField(node, 'packet_payload_size', br.u16at(p), p, 2); p += 2;
    MA.nodeField(node, 'reserved', br.u8at(p), p, 1); p += 1;
    MA.nodeField(node, 'FEC_encoding_ID', br.u8at(p), p, 1); p += 1;
    MA.nodeField(node, 'FEC_instance_ID', br.u16at(p), p, 2); p += 2;
    MA.nodeField(node, 'max_source_block_length', br.u16at(p), p, 2); p += 2;
    MA.nodeField(node, 'encoding_symbol_length', br.u16at(p), p, 2); p += 2;
    MA.nodeField(node, 'max_number_of_encoding_symbols', br.u16at(p), p, 2); p += 2;
    var ssi = readCString(br.u8, p, pe);
    MA.nodeField(node, 'scheme_specific_info', ssi || '(empty)', p, ssi.length + 1);
    p += ssi.length + 1;
    if (p + idSize > pe) return;
    var entries = idSize === 2 ? br.u16at(p) : br.u32at(p);
    MA.nodeField(node, 'entry_count', entries, p, idSize);
    p += idSize;
    for (var i = 0; i < entries && p + 6 <= pe; i++) {
      MA.nodeField(node, 'entry[' + i + '].block_count', br.u16at(p), p, 2);
      MA.nodeField(node, 'entry[' + i + '].block_size', br.u32at(p + 2), p + 2, 4);
      p += 6;
    }
  }

  function parseReservoir(br, node, ps, pe) {
    var f = readFull(br, ps, node);
    var idSize = f.version === 0 ? 2 : 4;
    if (ps + 4 + idSize > pe) return;
    var count = idSize === 2 ? br.u16at(ps + 4) : br.u32at(ps + 4);
    MA.nodeField(node, 'entry_count', count, ps + 4, idSize);
    var p = ps + 4 + idSize;
    var stride = idSize + 4;
    for (var i = 0; i < Math.min(count, MAX_FIELD_ROWS) && p + stride <= pe; i++, p += stride) {
      MA.nodeField(node, 'entry[' + i + '].item_ID', idSize === 2 ? br.u16at(p) : br.u32at(p), p, idSize);
      MA.nodeField(node, 'entry[' + i + '].symbol_count', br.u32at(p + idSize), p + idSize, 4);
    }
  }

  function parseGitn(br, node, ps, pe) {
    var count = entryCount(br.u16at(ps), ps, pe, 6, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, ps, 2);
    var p = ps + 2;
    for (var i = 0; i < count && p + 4 <= pe; i++) {
      MA.nodeField(node, 'entry[' + i + '].group_ID', br.u32at(p), p, 4);
      p += 4;
      var nm = readCString(br.u8, p, pe);
      MA.nodeField(node, 'entry[' + i + '].group_name', nm || '(empty)', p, nm.length + 1);
      p += nm.length + 1;
    }
  }

  function parseAvcC(br, node, ps, pe, tk, P) {
    var codec = MA.getCodec('h264');
    br.seek(ps);                       // parseAVCC reads from the cursor
    var cfg = codec ? codec.parseAVCC(br, pe, ps) : null;
    if (!cfg) { MA.nodeNote(node, 'H.264 codec module unavailable'); return; }
    cfg.table.rows.forEach(function (r) {
      MA.nodeField(node, r.name, String(r.value), r.offset || ps, 0);
    });
    node._tables = [cfg.table].concat(cfg.spsTables || [], cfg.ppsTables || []);
    if (tk) {
      tk.config.codecId = 'h264';
      tk.config.kind = 'video';
      tk.config.avcc = {
        lengthSize: cfg.lengthSize,
        ctx: codec.ctxFromAVCC(cfg),
        tables: node._tables
      };
      Object.assign(tk.config, {
        width: cfg.info.width || tk.config.width,
        height: cfg.info.height || tk.config.height,
        profile: cfg.info.profile,
        level: cfg.info.level,
        fps: cfg.info.fps
      });
    }
  }

  function parseHvcC(br, node, ps, pe, tk, P) {
    var codec = MA.getCodec('h265');
    if (!codec || !codec.parseHVCC) {
      MA.nodeNote(node, 'HEVC configuration record (' + (pe - ps) + ' bytes) — codec module unavailable');
      if (tk) { tk.config.codecId = 'h265'; tk.config.kind = 'video'; }
      return;
    }
    br.seek(ps);
    var cfg = codec.parseHVCC(br, pe, ps);
    (cfg.table ? cfg.table.rows : []).forEach(function (r) {
      MA.nodeField(node, r.name, String(r.value), r.offset || ps, 0);
    });
    node._tables = [cfg.table].concat(cfg.spsTables || [], cfg.ppsTables || [], cfg.vpsTables || []);
    // HEIF image items reference this record through ipma; keep the parsed
    // config on the node so the item can build a codec context for its data.
    if (!tk) {
      node._codecCfg = { codecId: 'h265', lengthSize: cfg.lengthSize,
                         ctx: codec.ctxFromConfig ? codec.ctxFromConfig(cfg) : {},
                         tables: node._tables, info: cfg.info };
    }
    if (tk) {
      tk.config.codecId = 'h265';
      tk.config.kind = 'video';
      tk.config.hvcc = { lengthSize: cfg.lengthSize, ctx: codec.ctxFromConfig ? codec.ctxFromConfig(cfg) : {}, tables: node._tables };
      if (cfg.info) Object.assign(tk.config, {
        width: cfg.info.width || tk.config.width,
        height: cfg.info.height || tk.config.height,
        profile: cfg.info.profile,
        level: cfg.info.level
      });
    }
  }

  function parseVvcC(br, node, ps, pe, tk, P) {
    var codec = MA.getCodec('h266');
    if (!codec || !codec.parseVVCC) {
      MA.nodeNote(node, 'VVC configuration record (' + (pe - ps) + ' bytes) — codec module unavailable');
      if (tk) { tk.config.codecId = 'h266'; tk.config.kind = 'video'; }
      return;
    }
    br.seek(ps);
    var cfg = codec.parseVVCC(br, pe, ps);
    (cfg.table ? cfg.table.rows : []).forEach(function (r) {
      MA.nodeField(node, r.name, String(r.value), r.offset || ps, 0);
    });
    node._tables = [cfg.table].concat(cfg.spsTables || [], cfg.ppsTables || [], cfg.vpsTables || []);
    if (tk) {
      tk.config.codecId = 'h266';
      tk.config.kind = 'video';
      tk.config.vvcc = { lengthSize: cfg.lengthSize, ctx: codec.ctxFromConfig ? codec.ctxFromConfig(cfg) : {}, tables: node._tables };
      // Only adopt SPS-derived dimensions when they are plausible — a config
      // record whose PTL block this build cannot navigate (e.g. the draft
      // layout in h266.mp4) can leave the SPS reader misaligned and reporting
      // a nonsense size, which must not override the container's tkhd values.
      if (cfg.info && cfg.info.width > 0 && cfg.info.height > 0) Object.assign(tk.config, {
        width: cfg.info.width, height: cfg.info.height
      });
      if (cfg.info) Object.assign(tk.config, {
        profile: cfg.info.profile || tk.config.profile,
        level: cfg.info.level || tk.config.level,
        bitDepth: cfg.info.bitDepth || cfg.info.bitDepthLuma || tk.config.bitDepth,
        chromaFormat: cfg.info.chromaFormatIdc,
        sar: cfg.info.sar, fullRange: cfg.info.fullRange
      });
    }
  }

  function parseAv1C(br, node, ps, pe, tk, P) {
    br.seek(ps);
    var b0 = br.u8at(ps), b1 = br.u8at(ps + 1), b2 = br.u8at(ps + 2), b3 = br.u8at(ps + 3);
    MA.nodeField(node, 'marker', (b0 >> 7) & 1, ps, 1);
    MA.nodeField(node, 'version', b0 & 0x7f, ps, 1);
    var profile = (b1 >> 5) & 7, level = b1 & 0x1f;
    MA.nodeField(node, 'seq_profile', profile, ps + 1, 1);
    MA.nodeField(node, 'seq_level_idx_0', level, ps + 1, 1);
    MA.nodeField(node, 'seq_tier_0', (b2 >> 7) & 1, ps + 2, 1);
    var highBitdepth = (b2 >> 6) & 1, twelveBit = (b2 >> 5) & 1, mono = (b2 >> 4) & 1;
    MA.nodeField(node, 'high_bitdepth', highBitdepth, ps + 2, 1);
    MA.nodeField(node, 'twelve_bit', twelveBit, ps + 2, 1);
    MA.nodeField(node, 'monochrome', mono, ps + 2, 1);
    var subX = (b2 >> 3) & 1, subY = (b2 >> 2) & 1;
    MA.nodeField(node, 'chroma_subsampling_x', subX, ps + 2, 1);
    MA.nodeField(node, 'chroma_subsampling_y', subY, ps + 2, 1);
    MA.nodeField(node, 'chroma_sample_position', b2 & 3, ps + 2, 1);
    MA.nodeField(node, 'initial_presentation_delay_present', (b3 >> 4) & 1, ps + 3, 1);
    if (!tk) {
      node._codecCfg = { codecId: 'av1', lengthSize: 4, ctx: null, tables: null,
                         info: { profile: 'Profile ' + profile, level: 'Level ' + level } };
    }
    if (tk) {
      tk.config.codecId = 'av1'; tk.config.kind = 'video';
      tk.config.profile = 'Profile ' + profile; tk.config.level = 'Level ' + level;
      tk.config.bitDepth = twelveBit ? 12 : (highBitdepth ? 10 : 8);
      var codec = MA.getCodec('av1');
      tk.config.config = codec && codec.parseAv1C ? codec.parseAv1C(br, pe, ps) : null;
    }
  }

  function parseVpcC(br, node, ps, pe, tk, P) {
    var vf = br.u32at(ps);
    var version = vf >>> 24;
    MA.nodeField(node, 'version', version, ps, 1);
    MA.nodeField(node, 'profile', br.u8at(ps + 4), ps + 4, 1);
    MA.nodeField(node, 'level', br.u8at(ps + 5), ps + 5, 1);
    var bits = br.u8at(ps + 6);
    MA.nodeField(node, 'bit_depth (luma)', (bits >> 4) & 0xf, ps + 6, 1);
    MA.nodeField(node, 'bit_depth (chroma)', bits & 0xf, ps + 6, 1);
    MA.nodeField(node, 'chroma_subsampling', br.u8at(ps + 7), ps + 7, 1);
    MA.nodeField(node, 'video_full_range_flag', br.u8at(ps + 8), ps + 8, 1);
    MA.nodeField(node, 'colour_primaries', br.u8at(ps + 9), ps + 9, 1);
    MA.nodeField(node, 'transfer_characteristics', br.u8at(ps + 10), ps + 10, 1);
    MA.nodeField(node, 'matrix_coefficients', br.u8at(ps + 11), ps + 11, 1);
    if (pe > ps + 12) MA.nodeField(node, 'codec_initialization_data_size', br.u16at(ps + 12), ps + 12, 2);
    if (tk) {
      tk.config.kind = 'video';
      tk.config.bitDepth = (bits >> 4) & 0xf;
      tk.config.profile = 'Profile ' + br.u8at(ps + 4);
      tk.config.level = 'Level ' + br.u8at(ps + 5);
    }
  }

  function parseEsds(br, node, ps, pe, tk, P) {
    readFull(br, ps, node);
    var data = br.u8;
    var TAG_NAMES = {
      0x03: 'ES_Descriptor', 0x04: 'DecoderConfigDescriptor',
      0x05: 'DecoderSpecificInfo', 0x06: 'SLConfigDescriptor',
      0x0e: 'ES_ID_Inc', 0x0f: 'ES_ID_Ref'
    };
    var OTI_NAMES = {
      0x20: 'MPEG-4 Visual', 0x21: 'H.264/AVC', 0x23: 'H.265/HEVC',
      0x40: 'MPEG-4 Audio (AAC)', 0x66: 'MPEG-2 AAC Main', 0x67: 'MPEG-2 AAC LC',
      0x68: 'MPEG-2 AAC SSR', 0x69: 'MPEG-2 Audio', 0x6b: 'MPEG-1 Audio',
      0x6c: 'JPEG', 0x6d: 'PNG', 0x6e: 'JPEG2000', 0xa3: 'Vorbis', 0xa5: 'AC-3',
      0xa6: 'E-AC-3', 0xa9: 'DTS', 0xad: 'Opus', 0xa1: 'FLAC'
    };

    /* MPEG-4 descriptors nest: ES_Descriptor holds DecoderConfigDescriptor,
     * which in turn holds DecoderSpecificInfo. A flat walk stops after the
     * outer descriptor's declared length, so the walk recurses into each
     * descriptor's payload once its fixed header fields are consumed. */
    function walkDescriptors(p, end, depth, oti) {
      var guard = 0;
      while (p < end && ++guard < 32) {
        var tag = data[p++];
        if (tag === 0 || tag === 0xff) break;
        var len = 0, b, sh = 0;
        do { b = data[p++]; len = (len << 7) | (b & 0x7f); sh += 7; } while ((b & 0x80) && sh < 28 && p < end);
        var dStart = p;
        var dEnd = Math.min(dStart + len, end);
        var tagName = TAG_NAMES[tag] || ('descriptor 0x' + tag.toString(16));
        MA.nodeField(node, tagName + '.length', len, p - (sh / 7 + 1), sh / 7 + 1);

        if (tag === 0x03 && dStart + 3 <= dEnd) {
          var esFlags = data[dStart + 2];
          MA.nodeField(node, 'ES_ID', (data[dStart] << 8) | data[dStart + 1], dStart, 2);
          MA.nodeField(node, 'streamDependenceFlag', (esFlags >> 7) & 1, dStart + 2, 1);
          MA.nodeField(node, 'URL_Flag', (esFlags >> 6) & 1, dStart + 2, 1);
          MA.nodeField(node, 'OCRstreamFlag', (esFlags >> 5) & 1, dStart + 2, 1);
          MA.nodeField(node, 'streamPriority', esFlags & 0x1f, dStart + 2, 1);
          var child = dStart + 3;
          if (esFlags & 0x80) child += 1;                              // dependsOn_ES_ID
          if (esFlags & 0x40 && child < dEnd) child += 1 + data[child]; // URL string
          if (esFlags & 0x20) child += 2;                              // OCR_ES_ID
          if (child < dEnd) walkDescriptors(child, dEnd, depth + 1, oti);
        } else if (tag === 0x04 && dStart + 13 <= dEnd) {
          oti = data[dStart];
          MA.nodeField(node, 'objectTypeIndication', '0x' + MA.pad(oti.toString(16), 2, '0') +
                      ' (' + (OTI_NAMES[oti] || 'unknown') + ')', dStart, 1);
          var st = data[dStart + 1] >> 2;
          MA.nodeField(node, 'streamType', st + (st === 5 ? ' (visual)' : st === 4 ? ' (audio)' : st === 3 ? ' (scene)' : ''), dStart + 1, 1);
          MA.nodeField(node, 'upStream', (data[dStart + 1] >> 1) & 1, dStart + 1, 1);
          MA.nodeField(node, 'bufferSizeDB', (data[dStart + 2] << 16) | (data[dStart + 3] << 8) | data[dStart + 4], dStart + 2, 3);
          var maxBr = ((data[dStart + 5] << 24) | (data[dStart + 6] << 16) | (data[dStart + 7] << 8) | data[dStart + 8]) >>> 0;
          var avgBr = ((data[dStart + 9] << 24) | (data[dStart + 10] << 16) | (data[dStart + 11] << 8) | data[dStart + 12]) >>> 0;
          MA.nodeField(node, 'maxBitrate', maxBr + ' bps', dStart + 5, 4);
          MA.nodeField(node, 'avgBitrate', avgBr + ' bps', dStart + 9, 4);
          if (tk) { tk.config.maxBitrate = maxBr; tk.config.avgBitrate = avgBr; }
          if (dStart + 13 < dEnd) walkDescriptors(dStart + 13, dEnd, depth + 1, oti);
        } else if (tag === 0x05) {
          if (oti === 0x20 || (tk && tk.config.codecId === 'mpeg4')) {
            /* MPEG-4 Visual: the DecoderSpecificInfo holds the start-code units
             * the decoder would otherwise see in-band — VOS (0xB0, profile and
             * level) and the VOL (0x20-0x2F, geometry + timing). Mining the VOL
             * here lets later VOP headers size their time_increment field. */
            var m4 = MA.getCodec('mpeg4');
            if (m4 && m4.parseVOL) {
              var dsi = data.subarray(dStart, dEnd);
              var units = MA.annexBUnits(dsi, dsi.length);
              var mined = false;
              for (var ui = 0; ui < units.length; ui++) {
                var ucode = dsi[units[ui].start];
                var ubase = dStart + units[ui].start;
                try {
                  if (ucode >= 0x20 && ucode <= 0x2F) {
                    var vol = m4.parseVOL(dsi.subarray(units[ui].start + 1, units[ui].end), ubase + 1);
                    vol.tables[0].rows.forEach(function (r) {
                      MA.nodeField(node, 'DecoderSpecificInfo.' + r.name, String(r.value),
                                   r.offset != null ? r.offset : ubase, 0);
                    });
                    node._tables = (node._tables || []).concat(vol.tables);
                    if (tk) {
                      if (!tk.config.ctx) tk.config.ctx = {};
                      tk.config.ctx.vol = vol.info;
                      if (vol.info.width) {
                        tk.config.width = tk.config.width || vol.info.width;
                        tk.config.height = tk.config.height || vol.info.height;
                      }
                    }
                    mined = true;
                  } else if (ucode === 0xB0 && units[ui].start + 1 < units[ui].end) {
                    var palByte = dsi[units[ui].start + 1];
                    var palText = m4.palName ? m4.palName(palByte) : ('0x' + MA.pad(palByte.toString(16), 2, '0'));
                    MA.nodeField(node, 'DecoderSpecificInfo.profile_and_level_indication', palText, ubase + 1, 1);
                    if (tk) tk.config.profile = tk.config.profile || palText;
                    mined = true;
                  }
                } catch (e) { /* a damaged descriptor must not abort the box parse */ }
              }
              if (!mined) MA.nodeField(node, 'DecoderSpecificInfo', len + ' bytes', dStart, len);
            } else {
              MA.nodeField(node, 'DecoderSpecificInfo', len + ' bytes (codec module unavailable)', dStart, len);
            }
          } else {
            var aac = MA.getCodec('aac');
            if (aac && aac.parseAudioSpecificConfig) {
              var asc = aac.parseAudioSpecificConfig(data, dStart, len);
              asc.table.rows.forEach(function (r) {
                MA.nodeField(node, 'AudioSpecificConfig.' + r.name, String(r.value), r.offset || dStart, 0);
              });
              node._tables = (node._tables || []).concat([asc.table]);
              if (tk) {
                tk.config.codecId = 'aac';
                tk.config.kind = 'audio';
                tk.config.asc = asc;
                Object.assign(tk.config, {
                  sampleRate: asc.info.sampleRate || tk.config.sampleRate,
                  channels: asc.info.channels || tk.config.channels,
                  profile: asc.info.aotName,
                  codecName: asc.info.aotName
                });
              }
            } else {
              MA.nodeField(node, 'AudioSpecificConfig', len + ' bytes (codec module unavailable)', dStart, len);
            }
          }
        } else if (tag === 0x06 && dStart < dEnd) {
          MA.nodeField(node, 'SLConfigDescriptor.predefined', data[dStart], dStart, 1);
        }
        p = dEnd;
      }
    }
    walkDescriptors(ps + 4, pe, 0, 0);
  }

  /* -------------------------------------------------------------- fragments */

  function parseTfhd(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    var trackId = br.u32at(p);
    MA.nodeField(node, 'track_ID', trackId, p, 4); p += 4;

    var tf = { trackId: trackId, flags: f.flags, sampleCount: 0, runs: [],
               moofOffset: P.moofOffset };
    if (f.flags & 0x000001) { tf.baseDataOffset = br.u64at(p); MA.nodeField(node, 'base_data_offset', String(tf.baseDataOffset), p, 8); p += 8; }
    if (f.flags & 0x000002) { tf.sampleDescriptionIndex = br.u32at(p); MA.nodeField(node, 'sample_description_index', tf.sampleDescriptionIndex, p, 4); p += 4; }
    if (f.flags & 0x000008) { tf.defaultSampleDuration = br.u32at(p); MA.nodeField(node, 'default_sample_duration', tf.defaultSampleDuration, p, 4); p += 4; }
    if (f.flags & 0x000010) { tf.defaultSampleSize = br.u32at(p); MA.nodeField(node, 'default_sample_size', tf.defaultSampleSize, p, 4); p += 4; }
    if (f.flags & 0x000020) { tf.defaultSampleFlags = br.u32at(p); MA.nodeField(node, 'default_sample_flags', '0x' + MA.pad(tf.defaultSampleFlags.toString(16), 8, '0'), p, 4); p += 4; }

    MA.nodeField(node, 'default-base-is-moof', (f.flags & 0x020000) ? 'yes' : 'no', ps + 1, 3);
    MA.nodeField(node, 'duration-is-empty', (f.flags & 0x010000) ? 'yes' : 'no', ps + 1, 3);

    // A moof is a *top-level* box, so by the time it is walked P.trak has
    // already been restored to null. Resolve the traf against the moov track
    // carrying the same track_ID.
    var fragTrak = null;
    for (var ti = 0; ti < P.traks.length; ti++) {
      if (P.traks[ti].tkhd && P.traks[ti].tkhd.id === trackId) { fragTrak = P.traks[ti]; break; }
    }
    P.fragmentTrak = fragTrak;
    if (fragTrak) fragTrak.tfhd = tf;
    if (P.trak) P.trak.tfhd = tf;
    P.currentTfhd = tf;
  }

  function parseTrun(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    var sampleCount = br.u32at(p);
    MA.nodeField(node, 'sample_count', sampleCount, p, 4); p += 4;

    var run = { sampleCount: sampleCount, flags: f.flags, version: f.version, samples: [] };
    if (f.flags & 0x000001) { run.dataOffset = br.u32at(p) | 0; MA.nodeField(node, 'data_offset', run.dataOffset, p, 4); p += 4; }
    if (f.flags & 0x000004) { run.firstSampleFlags = br.u32at(p); MA.nodeField(node, 'first_sample_flags', '0x' + MA.pad(run.firstSampleFlags.toString(16), 8, '0'), p, 4); p += 4; }

    // Each sample record is at most 16 bytes; bound the loop by the box size.
    var perSample = ((f.flags & 0x000100) ? 4 : 0) + ((f.flags & 0x000200) ? 4 : 0) +
                    ((f.flags & 0x000400) ? 4 : 0) + ((f.flags & 0x000800) ? 4 : 0);
    var maxSamples = perSample > 0 ? Math.floor((pe - p) / perSample) : sampleCount;
    var n = Math.min(sampleCount, Math.max(0, maxSamples));
    if (n < sampleCount) {
      MA.nodeField(node, 'sample_count (rejected: exceeds box size)', sampleCount + ' > max ' + n, ps + 4, 4);
    }
    var rowLimit = Math.min(n, MAX_FIELD_ROWS);
    for (var i = 0; i < n; i++) {
      var s = {};
      if (f.flags & 0x000100) { s.duration = br.u32at(p); p += 4; }
      if (f.flags & 0x000200) { s.size = br.u32at(p); p += 4; }
      if (f.flags & 0x000400) { s.flags = br.u32at(p); p += 4; }
      if (f.flags & 0x000800) {
        s.ctts = f.version === 0 ? br.u32at(p) : (br.u32at(p) | 0);
        p += 4;
      }
      run.samples.push(s);
      if (i < rowLimit) {
        var desc = [];
        if (s.duration != null) desc.push('dur=' + s.duration);
        if (s.size != null) desc.push('size=' + s.size);
        if (s.flags != null) desc.push('flags=0x' + MA.pad(s.flags.toString(16), 8, '0'));
        if (s.ctts != null) desc.push('ctts=' + s.ctts);
        MA.nodeField(node, 'sample[' + i + ']', desc.join(' '), ps + 8, 0);
      }
    }
    if (n > rowLimit) MA.nodeNote(node, '… ' + (n - rowLimit) + ' more samples');

    if (P.currentTfhd) P.currentTfhd.runs.push(run);
    var runTrak = P.fragmentTrak || P.trak;
    if (runTrak) {
      runTrak.truns = runTrak.truns || [];
      runTrak.truns.push({ tfhd: P.currentTfhd, run: run });
    }
  }

  function parseTrex(br, node, ps, pe, P) {
    readFull(br, ps, node);
    var trackId = br.u32at(ps + 4);
    MA.nodeField(node, 'track_ID', trackId, ps + 4, 4);
    MA.nodeField(node, 'default_sample_description_index', br.u32at(ps + 8), ps + 8, 4);
    var duration = br.u32at(ps + 12);
    MA.nodeField(node, 'default_sample_duration', duration, ps + 12, 4);
    var size = br.u32at(ps + 16);
    MA.nodeField(node, 'default_sample_size', size, ps + 16, 4);
    var flags = br.u32at(ps + 20);
    MA.nodeField(node, 'default_sample_flags', '0x' + MA.pad(flags.toString(16), 8, '0'), ps + 20, 4);
    P.trex[trackId] = { duration: duration, size: size, flags: flags,
                        descriptionIndex: br.u32at(ps + 8) };
  }

  function parseSidx(br, node, ps, pe) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    MA.nodeField(node, 'reference_ID', br.u32at(p), p, 4); p += 4;
    MA.nodeField(node, 'timescale', br.u32at(p), p, 4);
    var timescale = br.u32at(p); p += 4;
    var ept = f.version === 0 ? br.u32at(p) : br.u64at(p);
    MA.nodeField(node, 'earliest_presentation_time', String(ept), p, f.version === 0 ? 4 : 8);
    p += f.version === 0 ? 4 : 8;
    MA.nodeField(node, 'first_offset', String(f.version === 0 ? br.u32at(p) : br.u64at(p)), p, f.version === 0 ? 4 : 8);
    p += f.version === 0 ? 4 : 8;
    p += 2;                                          // reserved
    var count = br.u16at(p);
    MA.nodeField(node, 'reference_count', count, p, 2);
    p += 2;
    for (var i = 0; i < Math.min(count, MAX_FIELD_ROWS) && p + 12 <= pe; i++) {
      var w0 = br.u32at(p);
      var refType = (w0 >> 31) & 1;
      var refSize = w0 & 0x7fffffff;
      var dur = br.u32at(p + 4);
      var w2 = br.u32at(p + 8);
      MA.nodeField(node, 'reference[' + i + ']',
        (refType ? 'index' : 'media') + ', size=' + refSize + ', duration=' + dur +
        ' (' + (timescale ? (dur / timescale).toFixed(3) + ' s' : '') + '), SAP=' +
        (((w2 >> 31) & 1) ? 'yes type ' + ((w2 >> 28) & 7) : 'no'), p, 12);
      p += 12;
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more references');
  }

  function parseSsix(br, node, ps, pe) {
    readFull(br, ps, node);
    var count = br.u32at(ps + 4), p = ps + 8;
    MA.nodeField(node, 'subsegment_count', count, ps + 4, 4);
    for (var i = 0; i < count && p + 4 <= pe; i++) {
      var rangeCount = br.u32at(p);
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'subsegment[' + i + '].range_count', rangeCount, p, 4);
      p += 4;
      for (var j = 0; j < rangeCount && p + 4 <= pe; j++) {
        if (i < MAX_FIELD_ROWS && j < MAX_FIELD_ROWS) {
          MA.nodeField(node, 'subsegment[' + i + '].range[' + j + '].level', br.u8at(p), p, 1);
          MA.nodeField(node, 'subsegment[' + i + '].range[' + j + '].range_size', br.u32at(p) & 0xffffff, p, 4);
        }
        p += 4;
      }
    }
  }

  function parseTfra(br, node, ps, pe) {
    var f = readFull(br, ps, node), p = ps + 4;
    MA.nodeField(node, 'track_ID', br.u32at(p), p, 4); p += 4;
    var sizes = br.u32at(p);
    var trafSize = ((sizes >> 4) & 3) + 1;
    var trunSize = ((sizes >> 2) & 3) + 1;
    var sampleSize = (sizes & 3) + 1;
    MA.nodeField(node, 'length_size_of_traf_num', trafSize, p, 4);
    MA.nodeField(node, 'length_size_of_trun_num', trunSize, p, 4);
    MA.nodeField(node, 'length_size_of_sample_num', sampleSize, p, 4);
    p += 4;
    var declared = br.u32at(p);
    MA.nodeField(node, 'number_of_entries', declared, p, 4); p += 4;
    var timeWidth = f.version === 1 ? 8 : 4;
    var entryWidth = timeWidth * 2 + trafSize + trunSize + sampleSize;
    var count = Math.min(declared, Math.floor((pe - p) / entryWidth));
    if (count < declared) MA.nodeNote(node, 'Random-access table truncated: declared ' + declared + ', decoded ' + count + '.');

    function readSized(offset, width) {
      var value = 0;
      for (var k = 0; k < width; k++) value = value * 256 + br.u8at(offset + k);
      return value;
    }

    for (var i = 0; i < count; i++) {
      var entryStart = p;
      var time = timeWidth === 8 ? br.u64at(p) : br.u32at(p); p += timeWidth;
      var moofOffset = timeWidth === 8 ? br.u64at(p) : br.u32at(p); p += timeWidth;
      var traf = readSized(p, trafSize); p += trafSize;
      var trun = readSized(p, trunSize); p += trunSize;
      var sample = readSized(p, sampleSize); p += sampleSize;
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'entry[' + i + '].time', String(time), entryStart, timeWidth);
        MA.nodeField(node, 'entry[' + i + '].moof_offset', String(moofOffset), entryStart + timeWidth, timeWidth);
        MA.nodeField(node, 'entry[' + i + '].traf_number', traf, entryStart + timeWidth * 2, trafSize);
        MA.nodeField(node, 'entry[' + i + '].trun_number', trun, entryStart + timeWidth * 2 + trafSize, trunSize);
        MA.nodeField(node, 'entry[' + i + '].sample_number', sample, entryStart + timeWidth * 2 + trafSize + trunSize, sampleSize);
      }
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more entries');
  }

  function parseIloc(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var data = br.u8;
    var p = ps + 4;
    var offsetSize = (data[p] >> 4) & 0xf, lengthSize = data[p] & 0xf;
    var baseOffsetSize = (data[p + 1] >> 4) & 0xf, indexSize = (f.version === 1 || f.version === 2) ? (data[p + 1] & 0xf) : 0;
    MA.nodeField(node, 'offset_size', offsetSize, p, 1);
    MA.nodeField(node, 'length_size', lengthSize, p, 1);
    MA.nodeField(node, 'base_offset_size', baseOffsetSize, p + 1, 1);
    if (indexSize) MA.nodeField(node, 'index_size', indexSize, p + 1, 1);
    p += 2;
    var count = f.version < 2 ? br.u16at(p) : br.u32at(p);
    p += f.version < 2 ? 2 : 4;
    MA.nodeField(node, 'item_count', count, ps + 6, f.version < 2 ? 2 : 4);

    P.iloc = P.iloc || {};
    function readSized(n) { var v = 0; for (var i = 0; i < n; i++) v = v * 256 + data[p++]; return v; }

    for (var i = 0; i < Math.min(count, 4096) && p < pe; i++) {
      var itemId = f.version < 2 ? br.u16at(p) : br.u32at(p);
      p += f.version < 2 ? 2 : 4;
      var construction = 0;
      if (f.version === 1 || f.version === 2) { construction = br.u16at(p) & 0xf; p += 2; }  // construction_method
      p += 2;                                              // data_reference_index
      var baseOffset = readSized(baseOffsetSize);
      var extentCount = br.u16at(p); p += 2;
      var extents = [];
      for (var e = 0; e < Math.min(extentCount, 64); e++) {
        if (indexSize) readSized(indexSize);
        var extOffset = readSized(offsetSize);
        var extLen = readSized(lengthSize);
        extents.push({
          // construction_method 1 = offsets are relative to the idat payload.
          offset: construction === 1 && P.idatOffset != null ? P.idatOffset + extOffset
                                                            : baseOffset + extOffset,
          length: extLen
        });
      }
      P.iloc[itemId] = { baseOffset: baseOffset, construction: construction, extents: extents };
      var first = extents[0];
      var cmNote = construction ? ', construction=' + (construction === 1 ? 'idat' : construction) : '';
      if (i < MAX_FIELD_ROWS) MA.nodeField(node, 'item[' + i + ']', 'ID=' + itemId +
        ', base=' + baseOffset + ', offset=' + (first ? first.offset : '?') +
        ', length=' + (first ? first.length : '?') + ', extents=' + extentCount + cmNote, ps, 0);
    }
  }

  function parseInfe(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    var itemId = f.version >= 3 ? br.u32at(p) : br.u16at(p);
    p += f.version >= 3 ? 4 : 2;
    p += 2;                                     // protection_index
    var type = br.fourcc(p); p += 4;
    var name = readCString(br.u8, p, pe);
    MA.nodeField(node, 'item_ID', itemId, ps + 4, f.version >= 3 ? 4 : 2);
    MA.nodeField(node, 'item_type', "'" + type + "'", p - 4, 4);
    MA.nodeField(node, 'item_name', name, p, Math.max(0, Math.min(pe - p, 256)));
    if (f.version >= 2) {
      MA.nodeField(node, 'hidden_item', (f.flags & 1) ? 'yes' : 'no', ps + 1, 3);
    }
    P.items = P.items || {};
    var item = P.items[itemId] || (P.items[itemId] = { type: type, name: name, props: {} });
    item.type = type; item.name = name;
    item.hidden = !!(f.flags & 1);
    if (P.lastIspe) {
      item.props.ispe = P.lastIspe;              // order-based fallback…
      item.props.ispeFromOrder = true;           // …ipma overrides it later
      P.lastIspe = null;
    }
    return true;
  }

  /**
   * ipma — Item Property Association: binds each item to entries of the ipco
   * container by 1-based index. This is what turns a generic list of property
   * boxes (ispe/hvcC/…) into per-image dimensions and codec configs.
   */
  function parseIpma(br, node, ps, pe, P) {
    var f = readFull(br, ps, node);
    var p = ps + 4;
    var count = entryCount(br.u32at(p), p, pe, 2, node, 'entry_count');
    MA.nodeField(node, 'entry_count', count, p, 4);
    p += 4;
    P.ipma = P.ipma || {};
    for (var i = 0; i < count && p < pe; i++) {
      var itemId = f.version < 1 ? br.u16at(p) : br.u32at(p);
      p += f.version < 1 ? 2 : 4;
      var assocCount = br.u8at(p); p++;
      var assocs = [];
      for (var a = 0; a < assocCount && p < pe; a++) {
        if (f.flags & 1) {
          var v = br.u16at(p); p += 2;
          assocs.push({ essential: (v >> 15) & 1, index: v & 0x7fff });
        } else {
          var b = br.u8at(p); p++;
          assocs.push({ essential: (b >> 7) & 1, index: b & 0x7f });
        }
      }
      P.ipma[itemId] = assocs;
      if (i < MAX_FIELD_ROWS) {
        MA.nodeField(node, 'item[' + i + '].item_ID', itemId, ps, 0);
        MA.nodeField(node, 'item[' + i + '].property_indexes',
          assocs.map(function (as) { return as.index + (as.essential ? '!' : ''); }).join(', '), ps, 0);
      }
    }
    if (count > MAX_FIELD_ROWS) MA.nodeNote(node, '… ' + (count - MAX_FIELD_ROWS) + ' more entries');
  }

  function parseTrefChild(br, type, node, ps, pe) {
    var ids = [];
    for (var p = ps; p + 4 <= pe; p += 4) ids.push(br.u32at(p));
    MA.nodeField(node, 'track_IDs', ids.join(', '), ps, ids.length * 4);
    node.name = type + ' track reference';
  }

  function parseTrgrChild(br, node, ps, pe) {
    readFull(br, ps, node);
    MA.nodeField(node, 'track_group_id', br.u32at(ps + 4), ps + 4, 4);
  }

  /** A child of iref ('thmb', 'cdsc', …): from_item → to_item links. */
  var REF_NAMES = {
    thmb: 'thumbnail', thum: 'thumbnail (deprecated)', cdsc: 'describes',
    auxl: 'auxiliary image', dimg: 'derived image', base: 'base image'
  };

  function parseIrefChild(br, type, node, ps, pe, P) {
    var idSize = (P.irefVersion || 0) >= 1 ? 4 : 2;
    if (pe - ps < idSize + 2) return;
    var from = idSize === 4 ? br.u32at(ps) : br.u16at(ps);
    var count = br.u16at(ps + idSize);
    var to = [];
    var q = ps + idSize + 2;
    for (var i = 0; i < count && q + idSize <= pe; i++) {
      to.push(idSize === 4 ? br.u32at(q) : br.u16at(q));
      q += idSize;
    }
    MA.nodeField(node, 'from_item_ID', from, ps, idSize);
    MA.nodeField(node, 'reference_count', count, ps + idSize, 2);
    MA.nodeField(node, 'to_item_IDs', to.join(', '), ps + idSize + 2, Math.max(0, q - (ps + idSize + 2)));
    node.name = REF_NAMES[type] ? REF_NAMES[type] + ' reference' : node.name;
    P.itemRefs = P.itemRefs || [];
    P.itemRefs.push({ type: type, from: from, to: to });
  }

  /* ======================================================== track building */

  /**
   * Walk the length-prefixed NAL chain of a sample. Returns the first VCL
   * nal_unit_type, -2 for a valid chain without VCL, or -1 when the prefix
   * width does not fit.
   */
  function vvcNalChain(data, offset, size, lengthSize) {
    var p = offset, end = offset + size, vcl = -1;
    var ls = lengthSize | 0;
    if (!data || !size || ls < 1 || ls > 4) return -1;
    while (p < end) {
      if (p + ls + 2 > end) return -1;
      var len = 0;
      for (var i = 0; i < ls; i++) len = len * 256 + data[p + i];
      var hdr = p + ls;
      if (len < 2 || hdr + len > end) return -1;
      var t = (data[hdr + 1] >> 3) & 0x1f;
      if (t <= 11 && vcl < 0) vcl = t;
      p = hdr + len;
    }
    if (p !== end) return -1;
    return vcl < 0 ? -2 : vcl;
  }

  /** vvcC may carry a draft layout; recover the real prefix width from data. */
  function vvcDetectLengthSize(data, offset, size) {
    var order = [4, 3, 2, 1];
    for (var i = 0; i < order.length; i++) {
      if (vvcNalChain(data, offset, size, order[i]) !== -1) return order[i];
    }
    return 0;
  }

  /**
   * VVC samples are length-prefixed NAL units and the track may have no stss
   * box, so derive the picture type from the first VCL NAL header:
   * IDR/CRA/GDR (7..11) are I pictures, everything else is P/B.
   */
  function vvcSampleType(data, offset, size, lengthSize) {
    var t = vvcNalChain(data, offset, size, lengthSize);
    if (t < 0) return null;
    return (t >= 7 && t <= 11) ? 'I' : 'P/B';
  }

  /**
   * Parse the first VCL NAL of a VVC sample to read sh_slice_type, so P and B
   * pictures are distinguished instead of both reported as "P/B". Sets found
   * in-band are fed into ctx when the vvcC arrays did not provide them.
   */
  function vvcSamplePictureType(codec, ctx, data, offset, size, lengthSize) {
    if (!codec || !ctx || !data || !size) return null;
    var p = offset, end = offset + size, ls = lengthSize || 4;
    while (p + ls + 2 <= end) {
      var len = 0;
      for (var i = 0; i < ls; i++) len = len * 256 + data[p + i];
      var hdr = p + ls;
      if (len < 2 || hdr + len > end) break;
      var t = (data[hdr + 1] >> 3) & 0x1f;
      try {
        if (t <= 11) {
          var res = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (res && res.info && /^[IPB]$/.test(res.info.sliceType || '')) {
            return res.info.sliceType;
          }
          return null;
        }
        if (t === 15 && !ctx.sps) {
          var s = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (s && s.info && s.info.kind === 'sps') ctx.sps = s.info;
        } else if (t === 16 && !ctx.pps) {
          var q = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (q && q.info && q.info.kind === 'pps') ctx.pps = q.info;
        } else if (t === 19) {
          var ph = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (ph && ph.info) ctx.ph = ph.info;
        }
      } catch (e) {
        return null;
      }
      p = hdr + len;
    }
    return null;
  }

  /**
   * Parse the first VCL NAL of an H.264 sample (length-prefixed) to read
   * slice_type, so P and B pictures are told apart instead of both being
   * reported as "P/B". In-band SPS/PPS are fed into ctx when the avcC arrays
   * did not provide them.
   */
  function h264SamplePictureType(codec, ctx, data, offset, size, lengthSize) {
    if (!codec || !data || !size) return null;
    ctx = ctx || {};
    var p = offset, end = offset + size, ls = lengthSize || 4;
    while (p + ls + 1 <= end) {
      var len = 0;
      for (var i = 0; i < ls; i++) len = len * 256 + data[p + i];
      var hdr = p + ls;
      if (len < 1 || hdr + len > end) break;
      var t = data[hdr] & 0x1f;
      try {
        if (t === 1 || t === 2 || t === 5 || t === 19 || t === 20) {
          var res = codec.parseNAL(data, hdr, hdr + len, ctx);
          var st = res && res.info && res.info.sliceType;
          return (st && /^[IPBS]$/.test(st)) ? st : null;
        }
        if (t === 7 && !ctx.sps) {
          var sps = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (sps && sps.info && sps.info.kind === 'sps') ctx.sps = sps.info;
        } else if (t === 8 && !ctx.pps) {
          var pps = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (pps && pps.info && pps.info.kind === 'pps') ctx.pps = pps.info;
        }
      } catch (e) { return null; }
      p = hdr + len;
    }
    return null;
  }

  /**
   * Same for H.265 samples: read slice_type from the first VCL NAL so P and B
   * are distinguished. Parameter sets found in-band top up ctx when hev1/
   * hvcC carried none.
   */
  function hevcSamplePictureType(codec, ctx, data, offset, size, lengthSize) {
    if (!codec || !data || !size) return null;
    ctx = ctx || {};
    var p = offset, end = offset + size, ls = lengthSize || 4;
    while (p + ls + 2 <= end) {
      var len = 0;
      for (var i = 0; i < ls; i++) len = len * 256 + data[p + i];
      var hdr = p + ls;
      if (len < 2 || hdr + len > end) break;
      var t = (data[hdr] >> 1) & 0x3f;
      try {
        if (t <= 31) {
          var res = codec.parseNAL(data, hdr, hdr + len, ctx);
          var st = res && res.info && res.info.sliceType;
          return (st && /^[IPB]$/.test(st)) ? st : null;
        }
        if (t === 32 && !ctx.vps) {
          var vps = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (vps && vps.info && vps.info.kind === 'vps') ctx.vps = vps.info;
        } else if (t === 33 && !ctx.sps) {
          var sps = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (sps && sps.info && sps.info.kind === 'sps') ctx.sps = sps.info;
        } else if (t === 34 && !ctx.pps) {
          var pps = codec.parseNAL(data, hdr, hdr + len, ctx);
          if (pps && pps.info && pps.info.kind === 'pps') ctx.pps = pps.info;
        }
      } catch (e) { return null; }
      p = hdr + len;
    }
    return null;
  }

  function buildTrack(tk, P, result, data) {
    var cfg = tk.config || {};
    var st = tk.samples || {};
    var mdhd = tk.mdhd || {};
    var tkhd = tk.tkhd || {};
    var timescale = mdhd.timescale || (P.mvhd && P.mvhd.timescale) || 1;
    var handler = tk.hdlr ? tk.hdlr.handler : '';

    var kind = cfg.kind || HANDLER_TYPE[handler] || 'other';
    var fourcc = cfg.codecType || '';
    var map = CODEC_MAP[fourcc] || [null, null];
    if (!cfg.codecId && map[0]) cfg.codecId = map[0];

    // ---- per-sample sizes ----
    var sizes = st.sizes || [];
    var sampleCount = sizes.length || (st.sttsTotal || 0);

    // ---- decode times from stts ----
    var dts = new Float64Array(sampleCount);
    var totalDur = 0, idx = 0, stts = st.stts || [];
    for (var i = 0; i < stts.length && idx < sampleCount; i++) {
      var cnt = stts[i][0], delta = stts[i][1];
      for (var c = 0; c < cnt && idx < sampleCount; c++) { dts[idx++] = totalDur; totalDur += delta; }
    }
    for (; idx < sampleCount; idx++) dts[idx] = totalDur;    // stts shorter than stsz

    // ---- composition offsets from ctts ----
    var ctts = new Float64Array(sampleCount);
    var cttsTable = st.ctts || [];
    if (cttsTable.length) {
      var ci = 0, remaining = cttsTable[0][0];
      for (var j = 0; j < sampleCount; j++) {
        while (remaining <= 0 && ci < cttsTable.length - 1) { ci++; remaining = cttsTable[ci][0]; }
        ctts[j] = cttsTable[ci][1];
        remaining--;
      }
    }

    // ---- sample offsets from stsc + stco ----
    var chunkOffsets = st.chunkOffsets || [];
    var sampleOffsets = new Float64Array(sampleCount);
    var haveOffsets = false;
    if (chunkOffsets.length) {
      var stsc = (st.stsc && st.stsc.length) ? st.stsc : [[1, sampleCount, 1]];
      var si = 0, row = 0;
      for (var ch = 0; ch < chunkOffsets.length && si < sampleCount; ch++) {
        while (row + 1 < stsc.length && (ch + 1) >= stsc[row + 1][0]) row++;
        var perChunk = stsc[row][1];
        var off = chunkOffsets[ch];
        for (var k = 0; k < perChunk && si < sampleCount; k++) {
          sampleOffsets[si] = off;
          off += sizes[si] || 0;
          si++;
          haveOffsets = true;
        }
      }
    }

    var durationSec = mdhd.duration ? mdhd.duration / timescale : totalDur / timescale;
    if (!durationSec && P.mvhd && P.mvhd.timescale) {
      durationSec = tkhd.duration ? tkhd.duration / P.mvhd.timescale : 0;
    }
    var totalBytes = 0;
    for (var b = 0; b < sizes.length; b++) totalBytes += sizes[b];
    var bitrate = cfg.maxBitrate || (durationSec > 0 ? Math.round(totalBytes * 8 / durationSec) : null);

    var codecName = cfg.codecName ||
      (cfg.asc && cfg.asc.info && cfg.asc.info.aotName) ||
      CODEC_NAME[fourcc] || fourcc || 'unknown';

    var track = {
      id: tkhd.id || (tk.index + 1),
      type: kind,
      codec: cfg.codecId || fourcc,
      codecName: codecName,
      profile: cfg.profile || '',
      level: cfg.level || '',
      width: cfg.width || (tkhd.width ? Math.round(tkhd.width) : null),
      height: cfg.height || (tkhd.height ? Math.round(tkhd.height) : null),
      sampleRate: cfg.sampleRate || null,
      channels: cfg.channels || null,
      bitDepth: cfg.bitDepth || cfg.sampleSize || null,
      durationSec: durationSec || null,
      timescale: timescale,
      bitrate: bitrate,
      streamSize: totalBytes || null,
      sampleCount: sampleCount,
      language: tk.extendedLanguage || mdhd.language || '',
      handlerName: tk.hdlr ? tk.hdlr.name : '',
      fps: (kind === 'video' && durationSec > 0 && sampleCount) ? sampleCount / durationSec : null,
      extra: []
    };
    // tkhd stores the display dimensions (SAR already applied); the decoder
    // config stores the coded ones. The gap is the pixel aspect ratio.
    if (tkhd.width && tkhd.height) {
      track.extra.push({ label: 'Display aspect ratio', value: (tkhd.width / tkhd.height).toFixed(3) });
    }
    if (tkhd.width && cfg.width && Math.abs(tkhd.width - cfg.width) > 0.01) {
      track.extra.push({ label: 'Pixel aspect ratio', value: (tkhd.width / cfg.width).toFixed(3) });
    }
    if (cfg.colour) {
      var col = cfg.colour;
      if (col.primaries != null) track.extra.push({ label: 'Colour primaries', value: COLOUR_PRIMARIES[col.primaries] || ('index ' + col.primaries) });
      if (col.transfer != null) track.extra.push({ label: 'Transfer characteristics', value: COLOUR_TRANSFER[col.transfer] || ('index ' + col.transfer) });
      if (col.matrix != null) track.extra.push({ label: 'Matrix coefficients', value: COLOUR_MATRIX[col.matrix] || ('index ' + col.matrix) });
      if (col.fullRange != null) track.extra.push({ label: 'Colour range', value: col.fullRange ? 'Full' : 'Limited' });
    }
    if (cfg.avcc) track.extra.push({ label: 'NAL length size', value: cfg.avcc.lengthSize + ' bytes' });
    if (cfg.compressor) track.extra.push({ label: 'Compressor', value: cfg.compressor });
    if (tk.elst && tk.elst.length) {
      track.extra.push({ label: 'Edit list', value: tk.elst.length + ' entries' });
    }

    // ---- config/header pseudo frame ----
    var configFrame = null;
    var configTables = (cfg.avcc && cfg.avcc.tables) || (cfg.hvcc && cfg.hvcc.tables) ||
                       (cfg.vvcc && cfg.vvcc.tables) || (cfg.asc ? [cfg.asc.table] : null);
    if (configTables && configTables.length) {
      var cfgNode = findNode(tk.node, ['avcC', 'hvcC', 'vvcC', 'esds', 'av1C', 'vpcC']);
      configFrame = {
        track: track.id, index: 0, type: 'header', kind: 'header',
        codec: track.codec,
        offset: cfgNode ? cfgNode.offset : 0,
        size: cfgNode ? cfgNode.size : 0,
        keyframe: false,
        label: cfgNode ? cfgNode.code : 'DecoderConfigurationRecord',
        tables: configTables
      };
    }

    // ---- sample frames ----
    var cap = Math.min(sampleCount, MAX_FRAMES);
    var ctxKey = null;
    if (cfg.avcc || cfg.hvcc || cfg.vvcc || cfg.asc || cfg.ctx) {
      ctxKey = track.id + ':' + track.codec;
      result.codecContexts[ctxKey] = cfg.avcc ? cfg.avcc.ctx :
                                     cfg.hvcc ? cfg.hvcc.ctx :
                                     cfg.vvcc ? cfg.vvcc.ctx :
                                     cfg.asc ? cfg.asc.info :
                                     cfg.ctx || {};
    }
    var syncSet = st.stss || null;
    var frames = new Array(cap);
    var baseOffset = chunkOffsets.length ? chunkOffsets[0] : 0;
    var vvcCtx = null, vvcCodec = null;
    if (kind === 'video' && track.codec === 'h266') {
      vvcCodec = MA.getCodec('h266');
      if (cfg.vvcc) {
        var lsGuess = vvcDetectLengthSize(data, sampleOffsets[0] || baseOffset,
                                          sizes[0] || 0);
        if (lsGuess) cfg.vvcc.lengthSize = lsGuess;
        vvcCtx = cfg.vvcc.ctx || null;
      }
    }

    var h264Codec = (kind === 'video' && track.codec === 'h264') ? MA.getCodec('h264') : null;
    var h265Codec = (kind === 'video' && track.codec === 'h265') ? MA.getCodec('h265') : null;
    var h263Codec = (kind === 'video' && track.codec === 'h263') ? MA.getCodec('h263') : null;
    var nalCtx = cfg.avcc ? cfg.avcc.ctx : (cfg.hvcc ? cfg.hvcc.ctx : null);

    for (var fi = 0; fi < cap; fi++) {
      var isKey;
      if (syncSet) isKey = !!syncSet[fi + 1];
      else isKey = (fi === 0) || undefined;
      var typeLabel;
      var vvcType = null, sliceType = null, sampleType = null;
      var sOff = sampleOffsets[fi] || baseOffset;
      var sSize = sizes[fi] || 0;
      if (kind === 'video' && track.codec === 'h266') {
        var vLs = (cfg.vvcc && cfg.vvcc.lengthSize) || 4;
        sliceType = vvcSamplePictureType(vvcCodec, vvcCtx, data, sOff, sSize, vLs);
        vvcType = vvcSampleType(data, sOff, sSize, vLs);
      } else if (h264Codec) {
        sampleType = h264SamplePictureType(h264Codec, nalCtx, data, sOff, sSize,
          (cfg.avcc && cfg.avcc.lengthSize) || 4);
      } else if (h265Codec) {
        sampleType = hevcSamplePictureType(h265Codec, nalCtx, data, sOff, sSize,
          (cfg.hvcc && cfg.hvcc.lengthSize) || 4);
      } else if (h263Codec && h263Codec.probePicture) {
        try {
          var picInfo = h263Codec.probePicture(data.subarray(sOff, sOff + sSize));
          if (picInfo && picInfo.type) sampleType = picInfo.type;
        } catch (e) { sampleType = null; }
      }
      if (kind === 'video') {
        if (sliceType) {
          typeLabel = sliceType;
          if (!syncSet) isKey = sliceType === 'I';
        } else if (vvcType) {
          typeLabel = vvcType;
          if (!syncSet) isKey = vvcType === 'I';
        } else if (sampleType) {
          typeLabel = sampleType;
          if (!syncSet) isKey = sampleType === 'I';
        } else {
          typeLabel = syncSet ? (isKey ? 'I' : 'P/B') : (fi === 0 ? 'I' : '—');
        }
      } else if (kind === 'audio') typeLabel = 'audio';
      else if (kind === 'image') typeLabel = 'image';
      else typeLabel = 'sample';

      var fr = {
        track: track.id,
        index: fi + 1,
        type: typeLabel,
        kind: kind === 'subtitle' ? 'other' : kind,
        codec: track.codec,
        offset: sampleOffsets[fi] || baseOffset,
        size: sizes[fi] || 0,
        dtsSec: dts[fi] / timescale,
        ptsSec: (dts[fi] + ctts[fi]) / timescale,
        durationSec: (dts[fi + 1] != null && fi + 1 < cap ? (dts[fi + 1] - dts[fi]) : (stts.length ? stts[stts.length - 1][1] : 0)) / timescale,
        keyframe: !!isKey
      };

      if (kind === 'video' && (cfg.avcc || cfg.hvcc || cfg.vvcc)) {
        fr.syn = {
          codec: track.codec, kind: 'sample',
          offset: fr.offset, size: fr.size, base: fr.offset,
          lengthSize: (cfg.avcc && cfg.avcc.lengthSize) || (cfg.hvcc && cfg.hvcc.lengthSize) ||
                      (cfg.vvcc && cfg.vvcc.lengthSize) || 4,
          ctxKey: ctxKey
        };
      } else if (kind === 'video' && (cfg.codecId === 'mpeg4' || cfg.codecId === 'h263')) {
        // MPEG-4 Visual / H.263 samples are start-code framed (VOP/picture
        // data), not length-prefixed — the codec module scans the start codes.
        fr.syn = { codec: cfg.codecId, kind: 'raw', offset: fr.offset, size: fr.size, base: fr.offset, ctxKey: ctxKey };
      } else if (kind === 'video' && cfg.codecId) {
        fr.syn = { codec: cfg.codecId, kind: 'sample', offset: fr.offset, size: fr.size, base: fr.offset, lengthSize: 4, ctxKey: ctxKey };
      } else if (cfg.asc) {
        // Raw AAC has no per-frame header — hand the ASC to the codec module so
        // it can describe the access unit honestly.
        fr.syn = { codec: 'aac', kind: 'sample', offset: fr.offset, size: fr.size, base: fr.offset, ctxKey: ctxKey };
      } else if (cfg.codecId) {
        fr.syn = { codec: cfg.codecId, kind: 'raw', offset: fr.offset, size: fr.size, base: fr.offset, ctxKey: ctxKey };
      } else {
        // Subtitle / timed-text / unknown sample entries: no codec module can
        // decode these, but the frame still reports what the container knows.
        fr.syn = { codec: null, kind: 'raw', offset: fr.offset, size: fr.size, base: fr.offset };
      }
      frames[fi] = fr;
    }

    tk.built = frames;
    return { track: track, frames: frames, configFrame: configFrame };
  }

  function findNode(root, codes) {
    var found = null;
    (function walk(n) {
      if (found || !n) return;
      if (codes.indexOf(n.code) >= 0) { found = n; return; }
      (n.children || []).forEach(walk);
    })(root);
    return found;
  }

  /* ------------------------------------------------- fragmented samples */

  function buildFragmentFrames(P, result, data) {
    var out = [];
    var byTrack = {};
    result.tracks.forEach(function (t) { byTrack[t.id] = t; });

    P.traks.forEach(function (tk) {
      if (!tk.truns || !tk.truns.length) return;
      var trackId = tk.tkhd ? tk.tkhd.id : (tk.index + 1);
      var track = byTrack[trackId];
      var timescale = (tk.mdhd && tk.mdhd.timescale) || (P.mvhd && P.mvhd.timescale) || 1;
      var def = P.trex[trackId] || {};
      var decodeTime = tk.baseMediaDecodeTime || 0;
      var seq = 0;
      var cfg = tk.config || {};
      var vvcCodec = cfg.codecId === 'h266' ? MA.getCodec('h266') : null;
      var vvcCtx = cfg.vvcc ? (cfg.vvcc.ctx || null) : null;
      var vvcLenChecked = false;
      var h264Codec = cfg.codecId === 'h264' ? MA.getCodec('h264') : null;
      var h265Codec = cfg.codecId === 'h265' ? MA.getCodec('h265') : null;
      var h263Codec = cfg.codecId === 'h263' ? MA.getCodec('h263') : null;
      var nalCtx = cfg.avcc ? cfg.avcc.ctx : (cfg.hvcc ? cfg.hvcc.ctx : null);
      var ctxKey = trackId + ':' + (cfg.codecId || '');
      if (cfg.avcc || cfg.hvcc || cfg.vvcc || cfg.asc || cfg.ctx) {
        result.codecContexts[ctxKey] = cfg.avcc ? cfg.avcc.ctx :
                                       cfg.hvcc ? cfg.hvcc.ctx :
                                       cfg.vvcc ? cfg.vvcc.ctx :
                                       cfg.asc ? cfg.asc.info : cfg.ctx;
      }

      tk.truns.forEach(function (entry) {
        var tfhd = entry.tfhd || {};
        var run = entry.run;
        // Base offset: explicit, or the enclosing moof when default-base-is-moof.
        var base = tfhd.baseDataOffset != null ? tfhd.baseDataOffset
                 : (tfhd.moofOffset != null ? tfhd.moofOffset : 0);
        var offset = base + (run.dataOffset || 0);
        var sampleDuration = tfhd.defaultSampleDuration || def.duration || 0;
        var sampleSize = tfhd.defaultSampleSize || def.size || 0;

        for (var i = 0; i < run.samples.length && out.length < MAX_FRAMES; i++) {
          var s = run.samples[i];
          var dur = s.duration != null ? s.duration : sampleDuration;
          var size = s.size != null ? s.size : sampleSize;
          var flags = s.flags != null ? s.flags : (i === 0 && run.firstSampleFlags != null
                        ? run.firstSampleFlags : (tfhd.defaultSampleFlags != null
                        ? tfhd.defaultSampleFlags : def.flags || 0));
          var isKey = (flags & 0x00010000) === 0;      // sample_is_non_sync_sample
          var cts = s.ctts || 0;

          var kind = (track && track.type) || 'video';
          var typeLabel = kind === 'video' ? (isKey ? 'I' : 'P/B')
                        : kind === 'audio' ? 'audio' : 'sample';
          if (kind === 'video' && vvcCodec) {
            if (!vvcLenChecked) {
              var lsGuess = vvcDetectLengthSize(data, offset, size);
              if (lsGuess) {
                cfg.vvcc = cfg.vvcc || {};
                cfg.vvcc.lengthSize = lsGuess;
              }
              vvcLenChecked = true;
            }
            var vLs = (cfg.vvcc && cfg.vvcc.lengthSize) || 4;
            var picType = vvcSamplePictureType(vvcCodec, vvcCtx, data, offset, size, vLs);
            if (picType) {
              typeLabel = picType;
              if (picType === 'I') isKey = true;
            } else {
              var vType = vvcSampleType(data, offset, size, vLs);
              if (vType) {
                typeLabel = vType;
                if (vType === 'I') isKey = true;
              }
            }
          } else if (kind === 'video' && h264Codec) {
            var h264Type = h264SamplePictureType(h264Codec, nalCtx, data, offset, size,
              (cfg.avcc && cfg.avcc.lengthSize) || 4);
            if (h264Type) typeLabel = h264Type;
          } else if (kind === 'video' && h265Codec) {
            var h265Type = hevcSamplePictureType(h265Codec, nalCtx, data, offset, size,
              (cfg.hvcc && cfg.hvcc.lengthSize) || 4);
            if (h265Type) typeLabel = h265Type;
          } else if (kind === 'video' && h263Codec && h263Codec.probePicture) {
            try {
              var pic = h263Codec.probePicture(data.subarray(offset, offset + size));
              if (pic && pic.type) typeLabel = pic.type;
            } catch (e) { /* keep the container label */ }
          }

          var fr = {
            track: trackId, index: ++seq, type: typeLabel,
            kind: kind === 'subtitle' ? 'other' : kind,
            codec: (track && track.codec) || (cfg.codecId || ''),
            offset: offset, size: size,
            dtsSec: decodeTime / timescale,
            ptsSec: (decodeTime + cts) / timescale,
            durationSec: dur / timescale,
            keyframe: isKey
          };
          if (cfg.codecId && (kind === 'video' || kind === 'audio')) {
            fr.syn = {
              codec: cfg.codecId,
              kind: (cfg.avcc || cfg.hvcc || cfg.vvcc) ? 'sample' : (cfg.asc ? 'sample' : 'raw'),
              offset: offset, size: size, base: offset,
              lengthSize: (cfg.avcc && cfg.avcc.lengthSize) || (cfg.hvcc && cfg.hvcc.lengthSize) ||
                          (cfg.vvcc && cfg.vvcc.lengthSize) || 4,
              ctxKey: ctxKey
            };
          }
          out.push(fr);
          offset += size;
          decodeTime += dur;
        }
      });

      if (track) {
        track.sampleCount = (track.sampleCount || 0) + seq;
        track.fragmentSamples = seq;
        if (!track.sampleCount) track.sampleCount = seq;
      }
    });

    if (out.length >= MAX_FRAMES) P.notes.push('Fragment frame list capped at ' + MAX_FRAMES + ' samples.');
    return out;
  }

  MA.registerParser({
    id: 'mp4',
    name: 'MP4 (ISO BMFF)',
    extensions: ['mp4', 'm4v', 'm4a', 'mov', '3gp', 'avif', 'heic', 'mif1'],
    parse: parse
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
