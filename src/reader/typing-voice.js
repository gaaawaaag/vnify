// @ts-check
/** @import {Story,Unit} from '../types/story.js' */

/* Typing voice planning (docs/dev/audio.md): assigns each character in a book a stable, distinct soft-instrument
 * profile (Engine C: pentatonic acoustic textures) from optional `// @vn-voices` portraits or deterministic spread,
 * plans narration soft-taps, and computes gentle phrase-end prosody. Pure logic with no DOM or Web Audio dependency. */

/** @typedef {'dialogue'|'all'} SpeechScope */
/** @typedef {{pitch:number,instrument:number,tempo:number,warmth:number}} TypingVoiceProfile */
/** @typedef {{role:'character'|'thought'|'guest'|'narrator',profile:TypingVoiceProfile|null,softTap:boolean}} TypingDelivery */
/** @typedef {{shift:number,gainScale:number}} TypingProsody */

export const TYPING_CADENCE_MS=82;
export const INSTRUMENT_COUNT=6;
const PENTA_SEMITONES=Object.freeze([-3,0,2,4,7,9,12]);
const REGISTER_BANDS=Object.freeze([152,338,214,392,180,278]);
const SPEAKABLE=/[\p{L}\p{N}]/u;

/** @param {string} glyph */
export const isSpeakableGlyph=glyph=>SPEAKABLE.test(glyph);

/** @param {string} text */
function hashString(text) {
  let hash=2166136261>>>0;
  for(let i=0;i<text.length;i++) {
    hash^=text.charCodeAt(i);
    hash=Math.imul(hash,16777619)>>>0;
  }
  return hash;
}

/** @param {string} seed @param {string} salt */
function hashUnit(seed,salt) {
  return (hashString(`${seed}#${salt}`)%10000)/10000;
}

/** @param {number} value @param {number} min @param {number} max */
const clamp=(value,min,max)=>Math.min(max,Math.max(min,value));

/**
 * Derives a pleasant, non-fatiguing typing voice profile from a deterministic seed and an optional natural-language
 * voice portrait (such as `// @vn-voices` portraits).
 * @param {string} seed
 * @param {string} [portrait]
 * @returns {TypingVoiceProfile}
 */
export function deriveTypingProfile(seed,portrait='') {
  const text=portrait||'';
  const u1=hashUnit(seed,'p');
  const u2=hashUnit(seed,'w');
  const u3=hashUnit(seed,'t');
  const u4=hashUnit(seed,'i');

  const female=/女|少女|小姐|女士|太太|母亲|妈妈|姐|妹|阿姨|奶奶|婆婆|姑娘|萝莉|御姐|female|woman|girl|lady/i.test(text);
  const male=/男|少年|大叔|先生|父亲|爸爸|兄|哥|弟|老头|老者|老汉|船夫|绅士|male|man|boy|gentleman/i.test(text);
  const child=/幼|孩|童|小女孩|小男孩|稚嫩|童声|萝莉|child|kid|young girl/i.test(text);
  const elder=/老|年长|五十|六十|七十|沧桑|苍老|elder|old|aged/i.test(text);
  const low=/低沉|低哑|浑厚|磁性|粗犷|厚重|沉稳|deep|low|baritone|bass/i.test(text);
  const high=/清脆|尖细|清亮|高亢|甜美|活泼|元气|明快|bright|high|lively|cheerful/i.test(text);
  const calm=/冷静|平淡|克制|淡漠|理性|沉静|慢|温柔|柔和|calm|quiet|cool|gentle|soft|slow/i.test(text);
  const fast=/急|快|活泼|跳脱|元气|爽朗|话多|fast|quick|energetic|lively/i.test(text);

  let pitchMin=168;
  let pitchMax=356;
  if(child) {
    pitchMin=355;
    pitchMax=425;
  } else if(female&&!male) {
    pitchMin=elder?245:low?250:285;
    pitchMax=high?395:355;
  } else if(male&&!female) {
    pitchMin=elder||low?136:162;
    pitchMax=high?255:elder?185:225;
  } else if(low||elder) {
    pitchMin=145;
    pitchMax=215;
  } else if(high) {
    pitchMin=290;
    pitchMax=395;
  }

  const pitch=Math.round(clamp(pitchMin+(pitchMax-pitchMin)*u1,135,430));
  const baseWarmth=calm?0.66:high?0.42:0.54;
  const warmth=Number(clamp(baseWarmth+(u2-0.5)*0.16,0.32,0.85).toFixed(2));
  const baseTempo=fast?0.88:elder||calm?1.10:1.0;
  const tempo=Number(clamp(baseTempo+(u3-0.5)*0.10,0.84,1.22).toFixed(2));
  const instrument=Math.floor(u4*INSTRUMENT_COUNT)%INSTRUMENT_COUNT;
  return {pitch,instrument,tempo,warmth};
}

/**
 * Builds a deterministic map of typing voice profiles for every character in a book.
 * Characters with portraits follow their vocal cues; characters without portraits are spread evenly across
 * instruments and pitch bands so early cast members never collide.
 * @param {Story} story
 * @returns {Map<string,TypingVoiceProfile>}
 */
export function buildTypingCast(story) {
  /** @type {Map<string,TypingVoiceProfile>} */
  const cast=new Map();
  if(!story?.entities)return cast;
  const bookId=story.book?.id??'';
  const portraits=story.voices?.portraits??{};

  // Order characters by first dialogue/thought appearance, then any remaining declared characters.
  /** @type {string[]} */
  const order=[];
  const seen=new Set();
  for(const unit of story.units??[]) {
    const id=unit.speakerId;
    if(!id||seen.has(id))continue;
    if(story.entities.get(id)?.kind!=='character')continue;
    seen.add(id);
    order.push(id);
  }
  for(const [id,entity] of story.entities) {
    if(entity.kind!=='character'||seen.has(id))continue;
    seen.add(id);
    order.push(id);
  }

  const bookOffset=hashString(bookId);
  let spreadIndex=0;
  let lastInstrument=-1;
  for(const id of order) {
    const portrait=portraits[id]??'';
    const seed=`${bookId}:${id}`;
    if(portrait) {
      const profile=deriveTypingProfile(seed,portrait);
      if(profile.instrument===lastInstrument) {
        profile.instrument=(profile.instrument+1)%INSTRUMENT_COUNT;
      }
      lastInstrument=profile.instrument;
      cast.set(id,profile);
      continue;
    }
    const base=deriveTypingProfile(seed,'');
    const bandIndex=(bookOffset+spreadIndex)%REGISTER_BANDS.length;
    const instrument=(bookOffset+spreadIndex)%INSTRUMENT_COUNT;
    const nudge=Math.round((hashUnit(seed,'nudge')-0.5)*28);
    const pitch=Math.round(clamp(REGISTER_BANDS[bandIndex]+nudge,138,422));
    spreadIndex++;
    lastInstrument=instrument;
    cast.set(id,{pitch,instrument,tempo:base.tempo,warmth:base.warmth});
  }
  return cast;
}

/**
 * Resolves how a unit should sound during typing, or null when silent (documents, narration in dialogue-only scope).
 * @param {Unit|null|undefined} unit
 * @param {SpeechScope|'off'} scope
 * @param {Map<string,TypingVoiceProfile>|null|undefined} cast
 * @param {string} [bookId]
 * @returns {TypingDelivery|null}
 */
export function typingDeliveryOf(unit,scope,cast,bookId='') {
  if(!unit||unit.block?.kind==='document')return null;
  if(scope!=='dialogue'&&scope!=='all')return null;
  if(unit.kind==='narration') {
    return scope==='all'?{role:'narrator',profile:null,softTap:true}:null;
  }
  if(unit.speakerId) {
    const profile=cast?.get(unit.speakerId)??deriveTypingProfile(`${bookId}:${unit.speakerId}`);
    return {role:unit.kind==='thought'?'thought':'character',profile,softTap:false};
  }
  const guestKey=unit.guestSpeaker||unit.speaker||'other';
  const profile=deriveTypingProfile(`${bookId}:guest:${guestKey}`);
  return {role:unit.kind==='thought'?'thought':'guest',profile,softTap:false};
}

/**
 * Computes gentle pitch and loudness nuance by looking ahead 1–3 glyphs for clause/sentence-ending punctuation.
 * @param {readonly string[]} glyphs
 * @param {number} index
 * @returns {TypingProsody}
 */
export function typingProsodyAt(glyphs,index) {
  const tail=glyphs.slice(index+1,index+4).join('');
  if(/[？?]/.test(tail))return {shift:0.085,gainScale:1.04};
  if(/[！!]/.test(tail))return {shift:0.055,gainScale:1.08};
  if(/[…—]/.test(tail))return {shift:-0.055,gainScale:0.80};
  if(/[。.]/.test(tail))return {shift:-0.035,gainScale:0.92};
  return {shift:0,gainScale:1.0};
}

/**
 * Computes a gentle pentatonic note frequency (Hz) for Engine C within a non-fatiguing safe band [110, 540] Hz.
 * @param {TypingVoiceProfile} profile
 * @param {number} charCode
 * @param {number} stepIndex
 * @param {number} prosodyShift
 * @param {boolean} isThought
 * @returns {number}
 */
export function typingNoteHz(profile,charCode,stepIndex,prosodyShift,isThought) {
  const root=profile.pitch*(isThought?0.94:1);
  const idx=Math.abs((charCode+stepIndex*2)%4);
  const prosodySteps=prosodyShift>0.04?2:prosodyShift<-0.04?-2:0;
  const semi=PENTA_SEMITONES[idx]+prosodySteps;
  return clamp(root*Math.pow(2,(semi-2)/12),110,540);
}

/**
 * Perceptual equal-loudness compensation across the typing frequency range so low voices stay audible and high voices
 * never feel shrill.
 * @param {number} hz
 * @returns {number}
 */
export function pitchCompensation(hz) {
  return Math.pow(240/clamp(hz,120,500),0.58);
}
