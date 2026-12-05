/* ============================================================================
 * MediaAnalyzer — codecs/dts.js
 *
 * DTS core and DTS-HD extension substream, ETSI TS 102 114 V1.6.1.
 *
 * DTS core is a sync-frame format: the 32-bit SYNC starts every frame and the
 * bit-stream header (Table 5-1) carries the frame byte size (FSIZE), the core
 * sample rate and the channel arrangement, so a raw .dts file can be walked
 * frame by frame.
 *
 * DTS-HD adds an extension substream (ExSS, sync 0x64582025) whose header
 * (Table 7-2) gives its own byte size and frame duration. In an access unit it
 * follows the core frame at a DWORD boundary; DTS-HD-only streams consist of
 * the ExSS alone. The asset descriptors themselves are located by
 * nuAssetFsize but not expanded — the profile (MA / HRA / Express) is read
 * from the component sync words inside the extension payload.
 * ==========================================================================*/
(function (root) {
  'use strict';

  var MA = (root.MA = root.MA || {});
  var SR = MA.SyntaxReader, syn = MA.synSection;

  var MAX_FRAMES = 60000;

  /* ---- sync words (ETSI TS 102 114 §5.3, §7.5.2) ---- */
  var SYNC_CORE       = 0x7FFE8001;   // 16-bit big-endian core
  var SYNC_CORE_LE    = 0xFE7F0180;   // 16-bit little-endian core
  var SYNC_CORE14_BE  = 0x1FFFE800;   // 14-bit big-endian core
  var SYNC_CORE14_LE  = 0xFF1F00E8;   // 14-bit little-endian core
  var SYNC_EXSS       = 0x64582025;   // extension substream sync
  var SYNC_XCH        = 0x5A5A5A5A;
  var SYNC_X96        = 0x1D95F262;
  var SYNC_XXCH       = 0x47004A03;
  var SYNC_XBR        = 0x655E315E;
  var SYNC_LBR        = 0x0A801921;
  var SYNC_XLL        = 0x41A29547;

  /* Table 5-4 — channel counts for AMODE 0..15 (LFE counted separately). */
  var AMODE_CHANNELS = [1, 2, 2, 2, 2, 3, 3, 4, 4, 5, 6, 6, 6, 7, 8, 8];
  var AMODE_NAMES = [
    '1 channel — A (mono)',
    '2 channels — A + B (dual mono)',
    '2 channels — L + R (stereo)',
    '2 channels — (L+R) + (L-R) (sum-difference)',
    '2 channels — LT + RT (left and right total)',
    '3 channels — C + L + R',
    '3 channels — L + R + S',
    '4 channels — C + L + R + S',
    '4 channels — L + R + SL + SR',
    '5 channels — C + L + R + SL + SR',
    '6 channels — CL + CR + L + R + SL + SR',
    '6 channels — C + L + R + LR + RR + OV',
    '6 channels — CF + CR + LF + RF + LR + RR',
    '7 channels — CL + C + CR + L + R + SL + SR',
    '8 channels — CL + CR + L + R + SL1 + SL2 + SR1 + SR2',
    '8 channels — CL + C + CR + L + R + SL + S + SR'
  ];

  /* Table 5-5 — core sample rates. */
  var SFREQ = {
    1: 8000, 2: 16000, 3: 32000,
    6: 11025, 7: 22050, 8: 44100,
    11: 12000, 12: 24000, 13: 48000
  };

  /* Table 5-7 — nominal bit rates (kbps); index 29 is an open bit rate. */
  var RATES = [32, 56, 64, 96, 112, 128, 192, 224, 256, 320, 384, 448, 512,
               576, 640, 768, 960, 1024, 1152, 1280, 1344, 1408, 1411.2,
               1472, 1536];

  /* Table 5-17 — source PCM resolution; value = [bits, ES flag]. */
  var PCMR = {
    0: [16, 0], 1: [16, 1], 2: [20, 0], 3: [20, 1], 5: [24, 1], 6: [24, 0]
  };

  /* Table 7-3 — reference clock periods. */
  var REF_CLOCK = [1 / 32000, 1 / 44100, 1 / 48000, 0];

  var EXT_AUDIO_NAME = {
    0: 'Channel Extension (XCH)',
    2: 'Frequency Extension (X96)',
    6: 'Channel Extension (XXCH)'
  };

  /* ====================================================================== */

  function readU32(d, p) {
    return (d[p] * 16777216 + d[p + 1] * 65536 + d[p + 2] * 256 + d[p + 3]) >>> 0;
  }

  /** Identify the sync word at `p`; null when there is none. */
  function detectSync(d, p) {
    if (p + 4 > d.length) return null;
    var w = readU32(d, p);
    if (w === SYNC_CORE) return { type: 'core', endian: 'be' };
    if (w === SYNC_CORE_LE) return { type: 'core', endian: 'le' };
    if (w === SYNC_CORE14_BE) return { type: 'core14', endian: 'be' };
    if (w === SYNC_CORE14_LE) return { type: 'core14', endian: 'le' };
    if (w === SYNC_EXSS) return { type: 'exss', endian: 'be' };
    return null;
  }

  /** Find the next supported sync word at or after `from`. */
  function findNextSync(d, from, end) {
    for (var p = from; p + 4 <= end; p++) {
      var sk = detectSync(d, p);
      if (sk) return { pos: p, kind: sk };
    }
    return null;
  }

  /**
   * SyntaxReader over a core header. 16-bit little-endian streams store each
   * 16-bit word byte-swapped; the first 64 bytes are swapped into a scratch
   * buffer so the same field layout applies. Row offsets stay absolute.
   */
  function coreReader(d, off, end, base, endian) {
    if (endian === 'le') {
      var n = Math.min(end - off, 64);
      var tmp = new Uint8Array(n);
      var i;
      for (i = 0; i + 1 < n; i += 2) {
        tmp[i] = d[off + i + 1];
        tmp[i + 1] = d[off + i];
      }
      if (n & 1) tmp[n - 1] = d[off + n - 1];
      return new SR(tmp, { offset: 0, length: n, epb: false, base: base });
    }
    return new SR(d, { offset: off, length: Math.min(end - off, 64),
                       epb: false, base: base });
  }

  function openBlock(r, name, note) {
    r.group(name, note);
    r.depth++;
  }

  /** Record a field whose transmitted value is the coded value plus one. */
  function uPlus(r, name, n, note) {
    var raw = MA.BitReader.prototype.u.call(r, n);
    return r._rec(name, 'u(' + n + ') + 1', n, raw + 1, note);
  }

  function channelLayout(ch) {
    if (!ch) return '';
    if (ch === 1) return '1 (mono)';
    if (ch === 2) return '2 (stereo)';
    if (ch === 6) return '6 (5.1)';
    if (ch === 8) return '8 (7.1)';
    return String(ch) + (ch > 6 ? ' (7.1)' : '');
  }

  /* ----------------------------------------------------------- core header */

  function parseCoreHeader(d, off, end, base, endian) {
    var r = coreReader(d, off, end, base, endian);
    var info = { type: 'core', endian: endian };

    try {
      openBlock(r, 'core_frame_header( )');
      var sync = r.u('SYNC', 32);
      info.syncOk = sync === SYNC_CORE;
      r.note(endian === 'le'
        ? '0x7FFE8001 — DTS core sync (16-bit little-endian word order)'
        : '0x7FFE8001 — DTS core sync');

      var ftype = r.u('FTYPE', 1);
      info.frameType = ftype;
      r.note(ftype === 1 ? 'normal frame' : 'termination frame');

      var shortDef = r.u('SHORT', 5);
      info.shortDeficit = shortDef;
      r.note(ftype === 1 ? 'normal frame (SHORT = 31)' : 'deficit sample count ' + shortDef);

      var cpf = r.flag('CPF');
      info.crcPresent = !!cpf;
      r.note(cpf ? 'HCRC follows' : 'no header CRC');

      var nblks = r.u('NBLKS', 7);
      info.blocks = nblks + 1;
      info.samples = (nblks + 1) * 32;
      r.note((nblks + 1) + ' blocks — ' + info.samples + ' samples per channel');

      var fsize = r.u('FSIZE', 14);
      info.frameBytes = fsize + 1;
      r.note('(FSIZE + 1) = ' + info.frameBytes + ' bytes');

      var amode = r.u('AMODE', 6);
      info.amode = amode;
      var baseCh = amode < 16 ? AMODE_CHANNELS[amode] : null;
      r.note(amode < 16 ? AMODE_NAMES[amode] : 'user defined channel arrangement');

      var sfreq = r.u('SFREQ', 4);
      info.sfreq = sfreq;
      info.sampleRate = SFREQ[sfreq] || null;
      r.note(info.sampleRate ? info.sampleRate + ' Hz core' : 'invalid');

      var rate = r.u('RATE', 5);
      info.rateCode = rate;
      info.bitrate = RATES[rate] ? Math.round(RATES[rate] * 1000) : null;
      r.note(rate === 29 ? 'open bit rate' : info.bitrate ? (RATES[rate] + ' kbps nominal') : 'invalid');

      var fixed = r.flag('FixedBit');
      info.fixedBitrate = !!fixed;
      r.note(fixed ? 'fixed bit rate' : 'variable bit rate');

      var dynf = r.flag('DYNF');
      info.dynamicRange = !!dynf;
      r.note(dynf ? 'dynamic range coefficients present' : 'not present');

      var timef = r.flag('TIMEF');
      info.timeStamp = !!timef;
      r.note(timef ? 'embedded time stamps present' : 'not present');

      var auxf = r.flag('AUXF');
      info.auxData = !!auxf;
      r.note(auxf ? 'auxiliary data appended' : 'not present');

      var hdcd = r.flag('HDCD');
      info.hdcd = !!hdcd;
      r.note(hdcd ? 'HDCD mastered source' : '');

      var extId = r.u('EXT_AUDIO_ID', 3);
      info.extAudioId = extId;
      var extAudio = r.flag('EXT_AUDIO');
      info.extAudio = !!extAudio;
      r.note(extAudio ? (EXT_AUDIO_NAME[extId] || 'reserved') : 'no extended audio');

      r.flag('ASPF', 'DSYNC at the end of each subframe');

      var lff = r.u('LFF', 2);
      info.lff = lff;
      info.lfe = lff === 1 || lff === 2;
      r.note(['not present', 'present, interpolation factor 128',
              'present, interpolation factor 64', 'invalid'][lff]);

      r.flag('HFLAG', 'predictor history may be used');

      if (cpf) {
        r.cond('CPF == 1');
        r.u('HCRC', 16);
        r.endBlock();
      }

      var filts = r.flag('FILTS');
      info.filts = !!filts;
      r.note(filts ? 'perfect reconstruction filter' : 'non-perfect reconstruction filter');

      var vernum = r.u('VERNUM', 4);
      info.vernum = vernum;
      r.note(vernum === 7 ? 'current revision'
        : vernum < 7 ? 'future revision (compatible)' : 'future revision (incompatible)');

      r.u('CHIST', 2, 'copy history');

      var pcmr = r.u('PCMR', 3);
      var pcm = PCMR[pcmr];
      info.pcmr = pcmr;
      info.bitDepth = pcm ? pcm[0] : null;
      info.es = pcm ? !!pcm[1] : false;
      r.note(pcm ? pcm[0] + '-bit source' + (pcm[1] ? ', ES' : '') : 'invalid');

      var sumf = r.flag('SUMF');
      info.sumDifferenceFront = !!sumf;
      r.note(sumf ? 'front L/R sum-difference encoded' : 'L = L, R = R');

      var sums = r.flag('SUMS');
      info.sumDifferenceSurround = !!sums;
      r.note(sums ? 'surround sum-difference encoded' : 'Ls = Ls, Rs = Rs');

      if (vernum === 6) {
        r.cond('VERNUM == 6');
        var dn6 = r.u('DIALNORM', 4);
        info.dialnorm = -(16 + dn6);
        r.note('DNG ' + info.dialnorm + ' dB');
        r.endBlock();
      } else if (vernum === 7) {
        r.cond('VERNUM == 7');
        var dn7 = r.u('DIALNORM', 4);
        info.dialnorm = -dn7;
        r.note('DNG ' + info.dialnorm + ' dB');
        r.endBlock();
      } else {
        r.cond('VERNUM != 6 && VERNUM != 7');
        r.u('UNSPEC', 4);
        info.dialnorm = 0;
        r.note('unspecified, DNG = 0 dB');
        r.endBlock();
      }

      info.headerBits = r.bitPos();

      var lfeCh = info.lfe ? 1 : 0;
      info.channels = baseCh != null ? baseCh + lfeCh : null;

      r.endBlock();
      return {
        tables: [syn('core_frame_header( )', describeCore(info), r.rows)],
        info: info,
        headerBytes: Math.ceil(r.bitPos() / 8)
      };
    } catch (e) {
      info.error = String((e && e.message) || e);
      return { tables: [syn('core_frame_header( )', 'parse stopped early', r.rows)],
               info: info };
    }
  }

  function describeCore(info) {
    var parts = ['DTS core'];
    if (info.sampleRate) parts.push(info.sampleRate + ' Hz');
    if (info.channels) parts.push(info.channels + ' ch' + (info.lfe ? ' + LFE' : ''));
    if (info.bitDepth) parts.push(info.bitDepth + '-bit');
    if (info.blocks) parts.push(info.blocks + ' blocks/frame');
    if (info.frameBytes) parts.push(info.frameBytes + ' B/frame');
    return parts.join(', ');
  }

  /* ------------------------------------------------------- ExSS header */

  function parseExssHeader(d, off, end, base) {
    var len = Math.min(end - off, 4096);
    var r = new SR(d, { offset: off, length: len, epb: false, base: base });
    var info = { type: 'exss' };

    try {
      openBlock(r, 'extension_substream_header( )');
      var sync = r.u('SYNCEXTSSH', 32);
      info.syncOk = sync === SYNC_EXSS;
      r.note('0x64582025 — DTS-HD extension substream sync');

      r.u('UserDefinedBits', 8);
      info.extSSIndex = r.u('nExtSSIndex', 2);
      r.note('extension substream index ' + info.extSSIndex);

      var bsType = r.flag('bHeaderSizeType');
      var hb = bsType ? 12 : 8;
      var fb = bsType ? 20 : 16;
      r.note(bsType ? 'long header size (12 / 20 bits)' : 'short header size (8 / 16 bits)');

      info.headerBytes = uPlus(r, 'nuExtSSHeaderSize', hb,
        'header length from SYNCEXTSSH to nCRC16ExtSSHeader');
      info.frameBytes = uPlus(r, 'nuExtSSFsize', fb,
        'bytes in this extension substream frame');

      var staticPresent = r.flag('bStaticFieldsPresent');
      info.staticFields = !!staticPresent;
      info.numPresentations = 1;
      info.numAssets = 1;

      if (staticPresent) {
        r.cond('bStaticFieldsPresent');

        info.refClockCode = r.u('nuRefClockCode', 2);
        info.refClock = REF_CLOCK[info.refClockCode] || 0;
        r.note(info.refClock ? ('ref clock 1/' + Math.round(1 / info.refClock) + ' s')
                             : 'unused');

        var rawDur = MA.BitReader.prototype.u.call(r, 3);
        info.durationCode = 512 * (rawDur + 1);
        r._rec('nuExSSFrameDurationCode', '512 × (u(3) + 1)', 3,
               info.durationCode, 'reference clock cycles');
        info.duration = info.refClock ? info.durationCode * info.refClock : null;

        if (r.flag('bTimeStampFlag')) {
          r.cond('bTimeStampFlag');
          r.u('nuTimeStamp', 32);
          r.u('nLSB', 4);
          r.endBlock();
        }

        info.numPresentations = uPlus(r, 'nuNumAudioPresnt', 3);
        info.numAssets = uPlus(r, 'nuNumAssets', 3);

        var ssCount = info.extSSIndex + 1;
        var masks = [];
        var i, j;
        for (i = 0; i < info.numPresentations; i++) {
          masks[i] = r.uv('nuActiveExSSMask[' + i + ']', ssCount,
                          'active extension substreams');
        }
        for (i = 0; i < info.numPresentations; i++) {
          for (j = 0; j < ssCount; j++) {
            var name = 'nuActiveAssetMask[' + i + '][' + j + ']';
            if (((masks[i] >> j) & 1) === 1) {
              r.u(name, 8, 'active audio assets');
            } else {
              r._rec(name, '= 0', 0, 0, 'extension substream not active');
            }
          }
        }

        if (r.flag('bMixMetadataEnbl')) {
          r.cond('bMixMetadataEnbl');
          r.u('nuMixMetadataAdjLevel', 2);
          var rawMaskBits = MA.BitReader.prototype.u.call(r, 2);
          var mixMaskBits = (rawMaskBits + 1) << 2;
          r._rec('nuBits4MixOutMask', '(u(2) + 1) << 2', 2, mixMaskBits,
                 'width of nuMixOutChMask');
          var configs = uPlus(r, 'nuNumMixOutConfigs', 2);
          for (j = 0; j < configs; j++) {
            r.uv('nuMixOutChMask[' + j + ']', mixMaskBits);
          }
          r.endBlock();
        }

        r.endBlock();
      } else {
        r.cond('bStaticFieldsPresent == 0');
        r._rec('nuNumAudioPresnt', '= 1', 0, 1, 'default when static fields are absent');
        r._rec('nuNumAssets', '= 1', 0, 1, 'default when static fields are absent');
        r.endBlock();
      }

      var a;
      for (a = 0; a < info.numAssets; a++) {
        uPlus(r, 'nuAssetFsize[' + a + ']', fb, 'audio asset byte size');
      }

      r.group('AssetDescriptor{ … }',
        'asset descriptors are located by nuAssetFsize but not expanded');

      var bc = [];
      var p;
      for (p = 0; p < info.numPresentations; p++) {
        bc[p] = r.flag('bBcCorePresent[' + p + ']');
      }
      for (p = 0; p < info.numPresentations; p++) {
        if (bc[p]) {
          r.cond('bBcCorePresent[' + p + '] == 1');
          r.u('nuBcCoreExtSSIndex[' + p + ']', 2);
          r.u('nuBcCoreAssetIndex[' + p + ']', 3);
          r.endBlock();
        }
      }

      /* Reserved bits up to the header CRC, then the CRC itself. */
      var crcBit = info.headerBytes * 8 - 16;
      if (crcBit > r.bitPos()) {
        var skip = crcBit - r.bitPos();
        MA.BitReader.prototype.u.call(r, skip);
        r._rec('Reserved', 'u(' + skip + ')', skip, '…',
               'reserved bits before the header CRC');
      }
      if (r.bitPos() === crcBit && off + info.headerBytes <= end) {
        r.u('nCRC16ExtSSHeader', 16);
      }

      r.endBlock();

      /* Profile: search the extension payload for component sync words. */
      if (info.frameBytes > 0 && off + info.frameBytes <= end) {
        var scanEnd = off + info.frameBytes;
        var scanStart = off + Math.min(info.headerBytes || 0, info.frameBytes);
        var flags = scanComponents(d, scanStart, scanEnd);
        info.hasXLL = flags.xll;
        info.hasXBR = flags.xbr;
        info.hasLBR = flags.lbr;
      }

      return {
        tables: [syn('extension_substream_header( )', describeExss(info), r.rows)],
        info: info,
        headerBytes: info.headerBytes
      };
    } catch (e) {
      info.error = String((e && e.message) || e);
      return { tables: [syn('extension_substream_header( )', 'parse stopped early', r.rows)],
               info: info };
    }
  }

  /** Look for XLL / XBR / LBR component sync words in the extension payload. */
  function scanComponents(d, start, end) {
    var out = { xll: false, xbr: false, lbr: false };
    for (var p = start; p + 4 <= end; p++) {
      var w = readU32(d, p);
      if (w === SYNC_XLL) out.xll = true;
      else if (w === SYNC_XBR) out.xbr = true;
      else if (w === SYNC_LBR) out.lbr = true;
      if (out.xll && out.xbr && out.lbr) break;
    }
    return out;
  }

  function describeExss(info) {
    var parts = ['DTS-HD extension substream'];
    if (info.frameBytes) parts.push(info.frameBytes + ' B/frame');
    if (info.duration) parts.push((info.duration * 1000).toFixed(2) + ' ms/frame');
    if (info.numAssets) parts.push(info.numAssets + ' asset' + (info.numAssets > 1 ? 's' : ''));
    if (info.hasXLL) parts.push('XLL');
    else if (info.hasXBR) parts.push('XBR');
    else if (info.hasLBR) parts.push('LBR');
    return parts.join(', ');
  }

  /* --------------------------------------------------------- access unit */

  /** Is there an ExSS sync right after the core frame (DWORD aligned)? */
  function findExssAfter(d, coreOff, coreLen, end) {
    var a = coreOff + coreLen;
    var a4 = (a + 3) & ~3;
    for (var p = a; p <= a4 && p + 4 <= end; p++) {
      if (readU32(d, p) === SYNC_EXSS) return p;
    }
    return -1;
  }

  function profileOf(coreInfo, exssInfo) {
    if (exssInfo) {
      if (exssInfo.hasXLL) return { id: 'dts-hd-ma', name: 'DTS-HD Master Audio' };
      if (exssInfo.hasXBR) return { id: 'dts-hd-hra', name: 'DTS-HD High Resolution Audio' };
      if (exssInfo.hasLBR) return { id: 'dts-express', name: 'DTS Express' };
      return { id: 'dts-hd', name: 'DTS-HD' };
    }
    if (coreInfo && coreInfo.extAudio) {
      if (coreInfo.extAudioId === 0) return { id: 'dts-es', name: 'DTS-ES (Matrix)' };
      if (coreInfo.extAudioId === 6) return { id: 'dts-es', name: 'DTS-ES (Discrete 6.1)' };
      if (coreInfo.extAudioId === 2) return { id: 'dts-96-24', name: 'DTS 96/24' };
    }
    return { id: 'dts', name: 'DTS core' };
  }

  /* --------------------------------------------------------- stream walk */

  function analyzeStream(data, ctx) {
    ctx = ctx || {};
    var frames = [], tables = [], info = {};
    var pos = 0;

    var first = findNextSync(data, 0, data.length);
    if (!first) {
      info.error = 'no DTS sync word found';
      return { tables: tables, frames: frames, track: null, info: info };
    }
    if (first.kind.type === 'core14') {
      info.error = '14-bit packed DTS (' +
        (first.kind.endian === 'le' ? 'little' : 'big') + '-endian) is not decoded';
      return { tables: tables, frames: frames, track: null, info: info };
    }
    if (first.pos > 0) info.skippedBytes = first.pos;
    pos = first.pos;

    var sampleRate = null, channels = null, bitDepth = null;
    var lfe = false, totalBytes = 0, totalSamples = 0;
    var profile = null, nominalBitrate = null;
    var resyncs = 0;

    while (pos + 4 <= data.length && frames.length < MAX_FRAMES) {
      var sk = detectSync(data, pos);
      if (!sk) {
        var next = findNextSync(data, pos + 1, data.length);
        if (!next) break;
        resyncs++;
        pos = next.pos;
        continue;
      }
      if (sk.type === 'core14') {
        info.note = '14-bit packed DTS encountered later in the stream; ' +
                    'frame walking stopped';
        break;
      }

      var core = null, exss = null, auLen = 0;

      if (sk.type === 'core') {
        core = parseCoreHeader(data, pos, data.length, pos, sk.endian);
        if (!core.info.frameBytes || pos + core.info.frameBytes > data.length) break;
        auLen = core.info.frameBytes;
        var exOff = findExssAfter(data, pos, auLen, data.length);
        if (exOff > 0) {
          exss = parseExssHeader(data, exOff, data.length, exOff);
          if (exss.info.frameBytes > 0 &&
              exOff + exss.info.frameBytes <= data.length) {
            auLen = (exOff - pos) + exss.info.frameBytes;
          } else {
            exss = null;
          }
        }
      } else {
        exss = parseExssHeader(data, pos, data.length, pos);
        if (!exss.info.frameBytes || pos + exss.info.frameBytes > data.length) break;
        auLen = exss.info.frameBytes;
      }

      if (auLen < 4) break;

      var ci = core ? core.info : null;
      var ei = exss ? exss.info : null;
      if (!sampleRate && ci && ci.sampleRate) sampleRate = ci.sampleRate;
      if (!channels && ci && ci.channels) channels = ci.channels;
      if (!bitDepth && ci && ci.bitDepth) bitDepth = ci.bitDepth;
      if (ci && ci.lfe) lfe = true;
      if (!profile) profile = profileOf(ci, ei);
      if (!nominalBitrate && ci && ci.bitrate) nominalBitrate = ci.bitrate;

      var samples = ci ? ci.samples : 0;
      var dur = 0;
      if (ci && ci.sampleRate && ci.samples) dur = ci.samples / ci.sampleRate;
      else if (ei && ei.duration) dur = ei.duration;

      if (!sampleRate && ei && ei.sampleRate) sampleRate = ei.sampleRate;

      frames.push({
        index: frames.length,
        type: 'audio',
        keyframe: true,
        codec: 'dts',
        offset: pos,
        size: auLen,
        sampleRate: (sampleRate || (ci && ci.sampleRate) || null),
        channels: (channels || (ci && ci.channels) || null),
        duration: dur,
        syntax: {
          codec: 'dts', kind: 'sample',
          base: pos, offset: pos, size: auLen
        }
      });

      totalBytes += auLen;
      totalSamples += samples;
      pos += auLen;

      if (!tables.length && core) {
        tables = core.tables.slice();
        if (exss) tables = tables.concat(exss.tables);
      }
    }

    var duration = 0;
    for (var i = 0; i < frames.length; i++) duration += frames[i].duration || 0;

    var track = null;
    if (frames.length) {
      var measured = duration > 0 ? Math.round(totalBytes * 8 / duration) : null;
      track = {
        id: 1,
        type: 'audio',
        codec: 'dts',
        codecName: profile ? profile.name : 'DTS',
        profile: profile ? profile.id : 'dts',
        sampleRate: sampleRate,
        channels: channels,
        channelLayout: channelLayout(channels),
        bitDepth: bitDepth,
        sampleCount: totalSamples || frames.length,
        frameCount: frames.length,
        durationSec: duration || null,
        bitrate: measured || nominalBitrate || null
      };
    }

    info.sampleRate = sampleRate;
    info.channels = channels;
    info.bitDepth = bitDepth;
    info.lfe = lfe;
    info.profile = profile ? profile.id : null;
    info.profileName = profile ? profile.name : null;
    info.bitrate = track ? track.bitrate : nominalBitrate;
    info.durationSec = duration || null;
    info.frameCount = frames.length;
    if (resyncs) info.resyncs = resyncs;
    if (!frames.length && !info.note) info.note = 'no complete DTS frames found';

    return { tables: tables, frames: frames, track: track, info: info };
  }

  /** Called by framesyntax.js for a per-frame recipe (kind 'sample'). */
  function buildSampleSyntax(payload, spec) {
    spec = spec || {};
    var base = spec.base != null ? spec.base : 0;
    var tables = [];

    var sk = detectSync(payload, 0);
    if (!sk) {
      return [syn('dts_frame( )', 'no DTS sync word', [{
        name: 'error', syntax: '', bits: '', value: 'the sample does not start with a DTS sync word',
        note: '', offset: base, depth: 0
      }])];
    }

    if (sk.type === 'core') {
      var core = parseCoreHeader(payload, 0, payload.length, base, sk.endian);
      tables = tables.concat(core.tables);
      if (core.info.frameBytes > 0) {
        var exOff = findExssAfter(payload, 0, core.info.frameBytes, payload.length);
        if (exOff > 0) {
          var ex = parseExssHeader(payload, exOff, payload.length, base + exOff);
          tables = tables.concat(ex.tables);
        }
      }
      return tables;
    }

    if (sk.type === 'exss') {
      var exss = parseExssHeader(payload, 0, payload.length, base);
      return exss.tables;
    }

    return [syn('dts_frame( )', '14-bit packed DTS is not decoded', [{
      name: 'SYNC', syntax: '', bits: '', value: '14-bit packed DTS core',
      note: 'not decoded by this build', offset: base, depth: 0
    }])];
  }

  function makeContext() { return { codec: 'dts' }; }

  MA.registerCodec('dts', {
    id: 'dts',
    name: 'DTS / DTS-HD',
    parseCoreHeader: parseCoreHeader,
    parseExssHeader: parseExssHeader,
    buildSampleSyntax: buildSampleSyntax,
    analyzeStream: analyzeStream,
    makeContext: makeContext
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
