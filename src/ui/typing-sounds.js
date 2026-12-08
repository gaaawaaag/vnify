// @ts-check
/** @import {Story,Unit} from '../types/story.js' */
/** @import {SpeechScope,TypingDelivery,TypingVoiceProfile} from '../reader/typing-voice.js' */

import {
  TYPING_CADENCE_MS,
  buildTypingCast,
  isSpeakableGlyph,
  pitchCompensation,
  typingDeliveryOf,
  typingNoteHz,
  typingProsodyAt,
} from '../reader/typing-voice.js';

/* Character-differentiated typing sounds (docs/dev/audio.md): Engine C (six soft pentatonic acoustic instrument
 * textures) for dialogue & thoughts, paired with subtle theme-matched soft taps for narration. Synthesized on the
 * fly through Web Audio via the mixer's `typing` channel; monophonic stealing and cadence throttling keep fast typing
 * smooth and non-fatiguing. */

/** @typedef {{typing:(draw:(audio:AudioContext,channel:AudioNode)=>void)=>void}} TypingMixer */

const OVERTONE_RATIO=Object.freeze([4.0,2.0,2.92,3.0,1.5,2.0]);
const OVERTONE_GAIN=Object.freeze([0.06,0.11,0.07,0.08,0.12,0.09]);
const OVERTONE_DUR=Object.freeze([0.025,0.055,0.032,0.04,0.05,0.07]);
const BLIP_TRIM=1.18;
const SOFT_CEILING_HZ=1740;
/** @type {TypingVoiceProfile} */
const PREVIEW_PROFILE=Object.freeze({pitch:286,instrument:1,tempo:0.98,warmth:0.58});

/** @type {WeakMap<BaseAudioContext,{noise:AudioBuffer,buses:WeakMap<AudioNode,{bus:AudioNode,verb:ConvolverNode}>}>} */
const shared=new WeakMap();

/** @param {BaseAudioContext} ctx */
function sharedResources(ctx) {
  let found=shared.get(ctx);
  if(found)return found;
  const noise=ctx.createBuffer(1,ctx.sampleRate*2,ctx.sampleRate);
  const data=noise.getChannelData(0);
  // Warm pink-ish noise avoids piercing high-frequency hiss on taps and mallet attacks.
  let b0=0;
  let b1=0;
  let b2=0;
  for(let i=0;i<data.length;i++) {
    const w=Math.random()*2-1;
    b0=0.997*b0+w*0.029;
    b1=0.985*b1+w*0.032;
    b2=0.950*b2+w*0.048;
    data[i]=Math.max(-1,Math.min(1,(b0+b1+b2+w*0.12)*1.6));
  }
  found={noise,buses:new WeakMap()};
  shared.set(ctx,found);
  return found;
}

/** Creates a shared safety compressor + short warm room reverb once per channel. @param {BaseAudioContext} ctx @param {AudioNode} channel */
function channelBus(ctx,channel) {
  const {buses}=sharedResources(ctx);
  let found=buses.get(channel);
  if(found)return found;
  const bus=typeof ctx.createDynamicsCompressor==='function'?ctx.createDynamicsCompressor():ctx.createGain();
  if('threshold' in bus) {
    bus.threshold.value=-10;
    bus.knee.value=12;
    bus.ratio.value=6;
    bus.attack.value=0.003;
    bus.release.value=0.08;
  }
  bus.connect(channel);

  const length=Math.floor(ctx.sampleRate*1.1);
  const impulse=ctx.createBuffer(2,length,ctx.sampleRate);
  for(let c=0;c<2;c++) {
    const d=impulse.getChannelData(c);
    let lp=0;
    for(let i=0;i<length;i++) {
      lp=lp*0.72+(Math.random()*2-1)*0.28;
      d[i]=lp*Math.exp(-4.6*i/ctx.sampleRate);
    }
  }
  const verb=ctx.createConvolver();
  verb.buffer=impulse;
  verb.connect(bus);
  found={bus,verb};
  buses.set(channel,found);
  return found;
}

/**
 * Draws a subtle theme-matched soft tap for narration.
 * @param {BaseAudioContext} ctx
 * @param {AudioNode} out
 * @param {AudioBuffer} noise
 * @param {number} t
 * @param {number} charCode
 * @param {number} stepIndex
 * @param {number} gainScale
 * @param {string} theme
 */
function drawSoftTap(ctx,out,noise,t,charCode,stepIndex,gainScale,theme) {
  const jitter=0.94+((charCode*37+stepIndex*17)%100)/100*0.12;
  const gOut=ctx.createGain();
  gOut.gain.value=0.42*gainScale;
  gOut.connect(out);

  if(theme==='folio') {
    const src=ctx.createBufferSource();
    const flt=ctx.createBiquadFilter();
    const g=ctx.createGain();
    src.buffer=noise;
    flt.type='bandpass';
    flt.Q.value=2.6;
    flt.frequency.setValueAtTime(1450*jitter,t);
    g.gain.setValueAtTime(0.0001,t);
    g.gain.exponentialRampToValueAtTime(0.24,t+0.004);
    g.gain.exponentialRampToValueAtTime(0.0001,t+0.022);
    src.connect(flt).connect(g).connect(gOut);
    src.start(t,Math.random()*1.2);
    src.stop(t+0.03);

    const osc=ctx.createOscillator();
    const og=ctx.createGain();
    osc.type='triangle';
    osc.frequency.setValueAtTime(220*jitter,t);
    osc.frequency.exponentialRampToValueAtTime(165*jitter,t+0.024);
    og.gain.setValueAtTime(0.0001,t);
    og.gain.exponentialRampToValueAtTime(0.20,t+0.004);
    og.gain.exponentialRampToValueAtTime(0.0001,t+0.028);
    osc.connect(og).connect(gOut);
    osc.start(t);
    osc.stop(t+0.035);
    return;
  }

  if(theme==='soda') {
    const osc=ctx.createOscillator();
    const flt=ctx.createBiquadFilter();
    const og=ctx.createGain();
    osc.type='sine';
    osc.frequency.setValueAtTime(340*jitter,t);
    osc.frequency.exponentialRampToValueAtTime(410*jitter,t+0.024);
    flt.type='lowpass';
    flt.frequency.value=950;
    og.gain.setValueAtTime(0.0001,t);
    og.gain.exponentialRampToValueAtTime(0.18,t+0.005);
    og.gain.exponentialRampToValueAtTime(0.0001,t+0.032);
    osc.connect(flt).connect(og).connect(gOut);
    osc.start(t);
    osc.stop(t+0.04);
    return;
  }

  // Default / Dark: soft felt & wood tap.
  const osc=ctx.createOscillator();
  const og=ctx.createGain();
  osc.type='sine';
  osc.frequency.setValueAtTime(190*jitter,t);
  osc.frequency.exponentialRampToValueAtTime(145*jitter,t+0.028);
  og.gain.setValueAtTime(0.0001,t);
  og.gain.exponentialRampToValueAtTime(0.28,t+0.005);
  og.gain.exponentialRampToValueAtTime(0.0001,t+0.034);
  osc.connect(og).connect(gOut);
  osc.start(t);
  osc.stop(t+0.04);

  const src=ctx.createBufferSource();
  const flt=ctx.createBiquadFilter();
  const ng=ctx.createGain();
  src.buffer=noise;
  flt.type='lowpass';
  flt.frequency.value=900*jitter;
  ng.gain.setValueAtTime(0.0001,t);
  ng.gain.exponentialRampToValueAtTime(0.11,t+0.004);
  ng.gain.exponentialRampToValueAtTime(0.0001,t+0.020);
  src.connect(flt).connect(ng).connect(gOut);
  src.start(t,Math.random()*1.2);
  src.stop(t+0.028);
}

/**
 * Draws one Engine C (soft pentatonic acoustic instrument) syllable into `out` and room `send`.
 * @param {BaseAudioContext} ctx
 * @param {AudioNode} out
 * @param {AudioNode} send
 * @param {AudioBuffer} noise
 * @param {number} t
 * @param {{profile:TypingVoiceProfile,charCode:number,stepIndex:number,prosodyShift:number,gainScale:number,isThought:boolean}} opts
 */
function drawMusicalBlip(ctx,out,send,noise,t,{profile,charCode,stepIndex,prosodyShift,gainScale,isThought}) {
  const hz=typingNoteHz(profile,charCode,stepIndex,prosodyShift,isThought);
  const comp=pitchCompensation(hz)*gainScale*(isThought?0.65:1.0);
  const inst=profile.instrument%6;
  const dur=inst===5?0.095:inst===0?0.075:0.082;

  const masterLP=ctx.createBiquadFilter();
  masterLP.type='lowpass';
  const charBright=1.18-profile.warmth*0.52;
  const cutoff=isThought?Math.min(780,SOFT_CEILING_HZ*0.45):Math.min(2500,Math.max(720,SOFT_CEILING_HZ*charBright));
  masterLP.frequency.setValueAtTime(cutoff,t);
  masterLP.Q.value=0.65;

  const voiceGain=ctx.createGain();
  voiceGain.gain.setValueAtTime(1,t);
  voiceGain.connect(masterLP);
  masterLP.connect(out);

  const wet=ctx.createGain();
  wet.gain.value=isThought?0.34:0.10;
  masterLP.connect(wet).connect(send);

  const o1=ctx.createOscillator();
  const g1=ctx.createGain();
  o1.type=inst===3?'triangle':'sine';
  o1.frequency.setValueAtTime(inst===4?hz*1.04:hz,t);
  if(inst===4)o1.frequency.exponentialRampToValueAtTime(hz,t+0.025);
  g1.gain.setValueAtTime(0.0001,t);
  g1.gain.exponentialRampToValueAtTime(0.32*comp,t+0.006);
  g1.gain.exponentialRampToValueAtTime(0.0001,t+dur);
  o1.connect(g1).connect(voiceGain);
  o1.start(t);
  o1.stop(t+dur+0.02);

  const ratio=OVERTONE_RATIO[inst];
  if(hz*ratio<2400) {
    const o2=ctx.createOscillator();
    const g2=ctx.createGain();
    const oDur=OVERTONE_DUR[inst];
    o2.type='sine';
    o2.frequency.setValueAtTime(hz*ratio,t);
    g2.gain.setValueAtTime(0.0001,t);
    g2.gain.exponentialRampToValueAtTime(OVERTONE_GAIN[inst]*comp,t+0.004);
    g2.gain.exponentialRampToValueAtTime(0.0001,t+oDur);
    o2.connect(g2).connect(voiceGain);
    o2.start(t);
    o2.stop(t+oDur+0.02);
  }

  // Subtle mallet attack for marimba (0) and low wood bass (4).
  if(inst===0||inst===4) {
    const src=ctx.createBufferSource();
    const flt=ctx.createBiquadFilter();
    const ng=ctx.createGain();
    src.buffer=noise;
    flt.type='bandpass';
    flt.Q.value=2.2;
    flt.frequency.value=inst===0?1100:520;
    ng.gain.setValueAtTime(0.0001,t);
    ng.gain.exponentialRampToValueAtTime(0.07*comp,t+0.003);
    ng.gain.exponentialRampToValueAtTime(0.0001,t+0.016);
    src.connect(flt).connect(ng).connect(voiceGain);
    src.start(t,Math.random()*1.2);
    src.stop(t+0.025);
  }
}

/**
 * Creates the reader's typing sound synthesizer bound to the shared mixer.
 * @param {{mixer:TypingMixer,getTheme?:()=>string}} options
 */
export function createTypingSounds({mixer,getTheme=()=>document.documentElement.dataset.theme||'dark'}) {
  /** @type {Map<string,TypingVoiceProfile>} */
  let cast=new Map();
  let bookId='';
  /** @type {TypingDelivery|null} */
  let delivery=null;
  let lastBlipAt=-Infinity;
  let stepIndex=0;
  /** @type {{out:GainNode,send:GainNode,ctx:AudioContext}|null} */
  let current=null;
  /** @type {number[]} */
  let previewTimers=[];

  function duckCurrent(fade=0.004) {
    if(!current)return;
    const prev=current;
    current=null;
    try {
      const now=prev.ctx.currentTime;
      prev.out.gain.setTargetAtTime(0,now,fade);
      prev.send.gain.setTargetAtTime(0,now,fade*2.5);
    } catch {}
  }

  function clearPreview() {
    for(const id of previewTimers)clearTimeout(id);
    previewTimers=[];
  }

  /**
   * Plays one blip immediately through the mixer when the audio context is running.
   * @param {{delivery:TypingDelivery,charCode:number,stepIndex:number,prosodyShift:number,gainScale:number}} opts
   */
  function trigger({delivery:item,charCode,stepIndex:idx,prosodyShift,gainScale}) {
    mixer.typing((audio,channel)=>{
      if(audio.state!=='running')return;
      duckCurrent(0.004);
      const {noise}=sharedResources(audio);
      const {bus,verb}=channelBus(audio,channel);
      const out=audio.createGain();
      const send=audio.createGain();
      const micro=0.94+Math.random()*0.12;
      const level=(item.softTap?1.0:BLIP_TRIM)*micro;
      out.gain.value=level;
      send.gain.value=level;
      out.connect(bus);
      send.connect(verb);

      const start=audio.currentTime+0.004;
      if(item.softTap||!item.profile) {
        drawSoftTap(audio,out,noise,start,charCode,idx,gainScale,getTheme());
      } else {
        drawMusicalBlip(audio,out,send,noise,start,{
          profile:item.profile,
          charCode,
          stepIndex:idx,
          prosodyShift,
          gainScale,
          isThought:item.role==='thought',
        });
      }

      const mine={out,send,ctx:audio};
      current=mine;
      setTimeout(()=>{
        try {
          out.disconnect();
          send.disconnect();
        } catch {}
        if(current===mine)current=null;
      },450);
    });
  }

  return {
    /** Rebuilds the book's deterministic typing voice cast when opening a story. @param {Story|null|undefined} story */
    setStory(story) {
      cast=story?buildTypingCast(story):new Map();
      bookId=story?.book?.id??'';
      delivery=null;
      lastBlipAt=-Infinity;
      stepIndex=0;
    },
    /** Prepares typing sounds for a freshly animated unit. @param {Unit|null|undefined} unit @param {SpeechScope|'off'} scope */
    beginUnit(unit,scope) {
      clearPreview();
      duckCurrent(0.006);
      delivery=typingDeliveryOf(unit,scope,cast,bookId);
      lastBlipAt=-Infinity;
      stepIndex=0;
    },
    /** Updates the current unit's delivery if scope changed mid-unit without resetting cadence. @param {Unit|null|undefined} unit @param {SpeechScope|'off'} scope */
    syncUnit(unit,scope) {
      delivery=typingDeliveryOf(unit,scope,cast,bookId);
      if(!delivery)duckCurrent(0.006);
    },
    /** Called once per revealed glyph during typewriter animation. @param {readonly string[]} glyphs @param {number} visibleCount */
    step(glyphs,visibleCount) {
      if(!delivery)return;
      const index=visibleCount-1;
      if(index<0||index>=glyphs.length)return;
      const glyph=glyphs[index];
      if(!isSpeakableGlyph(glyph))return;
      const now=performance.now();
      const tempo=delivery.softTap?0.95:(delivery.profile?.tempo??1);
      const minGap=TYPING_CADENCE_MS*tempo;
      if(now-lastBlipAt<minGap)return;
      lastBlipAt=now;
      const {shift,gainScale}=typingProsodyAt(glyphs,index);
      trigger({
        delivery,
        charCode:glyph.codePointAt(0)??65,
        stepIndex:stepIndex++,
        prosodyShift:shift,
        gainScale,
      });
    },
    /** Silences any active typing blip and clears the active unit. */
    stop() {
      clearPreview();
      delivery=null;
      duckCurrent(0.008);
    },
    /** Plays a brief two-note preview when the reader enables typing sounds or adjusts their volume. */
    preview() {
      clearPreview();
      /** @type {TypingDelivery} */
      const item={role:'character',profile:PREVIEW_PROFILE,softTap:false};
      previewTimers.push(window.setTimeout(()=>trigger({delivery:item,charCode:20320,stepIndex:0,prosodyShift:0,gainScale:0.95}),85));
      previewTimers.push(window.setTimeout(()=>trigger({delivery:item,charCode:22909,stepIndex:1,prosodyShift:0.05,gainScale:0.95}),195));
    },
  };
}
