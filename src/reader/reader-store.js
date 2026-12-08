// @ts-check
import {isColor} from '../core/colors.js';

/** @typedef {'off'|'typing'|'voice'} SpeechMode */
/** @typedef {'typing'|'voice'} ActiveSpeechMode */
/** @typedef {'dialogue'|'all'} SpeechScope */
/**
 * @typedef {{
 *   font:number,speed:number,delay:number,effects:boolean,debug:boolean,split:'script'|'paragraph',
 *   speechMode:SpeechMode,speechModeOn:ActiveSpeechMode,speechScope:SpeechScope,typingVolume:number,
 *   masterVolume:number,musicVolume:number,ambienceVolume:number,effectsVolume:number,uiVolume:number,
 *   voiceVolume:number,voiceRate:number
 * }} ReaderSettings
 */

// Fish Audio models the reader offers; the free development model comes first and is the default.
export const FISH_MODELS=['s2.1-pro-free','s2.1-pro'];
// ElevenLabs speech models the reader offers; the first is the default.
export const ELEVENLABS_MODELS=['eleven_v4','eleven_v4_turbo','eleven_v3','eleven_multilingual_v2','eleven_flash_v2_5'];
// Gemini TTS models the reader offers; the first is the default.
export const GEMINI_TTS_MODELS=['gemini-3.8-flash-tts','gemini-3.8-flash-lite-tts'];

// split: 'script' shows one unit per screen (short lines the parser joins stay together); 'paragraph' puts each source
// paragraph on one screen.
// Memory/dream effects always show and the source/line debug line stays off; the settings no longer offer them.
// speechMode: mutually exclusive text audio ('off', 'typing' blips, or 'voice' TTS); speechModeOn: what the quick
// switch restores when turning back on; speechScope: 'dialogue' or 'all' (with narration); volumes 0–100; voiceRate 0.5–2.
/** @type {ReaderSettings} */
const defaults={
  font:20,speed:20,delay:2.5,effects:true,debug:false,split:'script',
  speechMode:'typing',speechModeOn:'typing',speechScope:'all',typingVolume:60,
  masterVolume:100,musicVolume:70,ambienceVolume:60,effectsVolume:80,uiVolume:50,voiceVolume:100,voiceRate:1,
};

/** @param {unknown} value @returns {ReaderSettings} */
export function normalizeSettings(value) {
  const raw=/** @type {Record<string,any>} */(value&&typeof value==='object'?value:{});
  const settings={...defaults};
  settings.font=Math.max(16,Math.min(32,Number(raw.font)||defaults.font));
  settings.speed=[0,20,40,75].includes(Number(raw.speed))?Number(raw.speed):defaults.speed;
  settings.delay=Math.max(1,Math.min(8,Number(raw.delay)||2.5));
  settings.split=raw.split==='paragraph'?'paragraph':'script';

  // Migrate legacy `{voice, voiceOn}` records cleanly when `speechMode` is absent.
  if(raw.speechMode!==undefined) {
    settings.speechMode=raw.speechMode==='off'||raw.speechMode==='typing'||raw.speechMode==='voice'?raw.speechMode:defaults.speechMode;
  } else if(raw.voice==='dialogue'||raw.voice==='all') {
    settings.speechMode='voice';
  } else {
    settings.speechMode=defaults.speechMode;
  }

  if(settings.speechMode!=='off') {
    settings.speechModeOn=settings.speechMode;
  } else if(raw.speechModeOn==='typing'||raw.speechModeOn==='voice') {
    settings.speechModeOn=raw.speechModeOn;
  } else {
    settings.speechModeOn=defaults.speechModeOn;
  }

  if(raw.speechScope==='dialogue'||raw.speechScope==='all') {
    settings.speechScope=raw.speechScope;
  } else if(raw.voice==='dialogue'||raw.voice==='all') {
    settings.speechScope=raw.voice;
  } else if(raw.voiceOn==='dialogue'||raw.voiceOn==='all') {
    settings.speechScope=raw.voiceOn;
  } else {
    settings.speechScope=defaults.speechScope;
  }

  const volumeKeys=/** @type {const} */(['typingVolume','masterVolume','musicVolume','ambienceVolume','effectsVolume','uiVolume','voiceVolume']);
  for(const key of volumeKeys) {
    const rawValue=raw[key];
    const volume=rawValue===undefined||rawValue===null||rawValue===''?NaN:Math.round(Number(rawValue));
    settings[key]=Number.isFinite(volume)?Math.max(0,Math.min(100,volume)):defaults[key];
  }
  settings.voiceRate=Math.max(0.5,Math.min(2,Number(raw.voiceRate)||1));
  settings.effects=true;
  settings.debug=false;
  return settings;
}

// Reading settings and character colours stay in this browser (localStorage); positions live on the shelf.
/** @param {{getLocalStorage?:()=>Pick<Storage,'getItem'|'setItem'>}} [options] */
export function createReaderStore({getLocalStorage=()=>globalThis.localStorage}={}) {
  /** @param {string} key */
  function readPreference(key) {
    try { return JSON.parse(getLocalStorage().getItem(key)||'null'); } catch { return null; }
  }
  /** @param {string} key @param {unknown} value */
  function writePreference(key,value) { getLocalStorage().setItem(key,JSON.stringify(value)); }
  return {
    readSettings:()=>normalizeSettings(readPreference('vn-settings')),
    /** @param {ReaderSettings} value */
    saveSettings:value=>writePreference('vn-settings',value),
    readColors() {
      /** @type {Record<string,string>} */
      const colors=Object.create(null);
      const value=readPreference('vn-character-colors');
      if(value&&typeof value==='object') {
        for(const [key,color] of Object.entries(value)) {
          if(isColor(color))colors[key]=color;
        }
      }
      return colors;
    },
    /** @param {Record<string,string>} value */
    saveColors:value=>writePreference('vn-character-colors',value),
    // Browser voices chosen per book ({narrator,other,characters:{id:name}}); voices differ between devices, so they stay here.
    /** @param {string} bookId */
    readVoices(bookId) {
      const value=readPreference('vn-voices')?.[bookId];
      if(!value||typeof value!=='object')return {characters:{}};
      const name=(/** @type {unknown} */ v)=>typeof v==='string'&&v?v:undefined;
      /** @type {Record<string,string>} */
      const characters=Object.fromEntries(Object.entries(value.characters??{}).filter(([,v])=>typeof v==='string'&&v));
      return {narrator:name(value.narrator),other:name(value.other),characters};
    },
    // Speech services set up in this browser: each service's key and model (and Fish Audio voices saved earlier, {id,label}).
    // Keys stay here.
    readTts() {
      const saved=readPreference('vn-tts');
      const fish=saved?.fish;
      const eleven=saved?.elevenlabs;
      const gemini=saved?.gemini;
      const text=(/** @type {unknown} */ v,/** @type {number} */ limit)=>typeof v==='string'?v.trim().slice(0,limit):'';
      const voices=Array.isArray(fish?.voices)
        ?fish.voices.filter((/** @type {any} */ v)=>/^[A-Za-z0-9_-]{1,128}$/.test(v?.id))
          .map((/** @type {any} */ v)=>({id:v.id,label:text(v.label,200)||v.id})).slice(0,200)
        :[];
      return {
        fish:{key:text(fish?.key,512),model:FISH_MODELS.includes(fish?.model)?fish.model:FISH_MODELS[0],voices},
        elevenlabs:{key:text(eleven?.key,512),model:ELEVENLABS_MODELS.includes(eleven?.model)?eleven.model:ELEVENLABS_MODELS[0]},
        gemini:{key:text(gemini?.key,512),model:GEMINI_TTS_MODELS.includes(gemini?.model)?gemini.model:GEMINI_TTS_MODELS[0]},
      };
    },
    /** @param {unknown} value */
    saveTts:value=>writePreference('vn-tts',value),
    /** @param {string} bookId @param {unknown} cast */
    saveVoices(bookId,cast) {
      const all=readPreference('vn-voices');
      writePreference('vn-voices',{...(all&&typeof all==='object'?all:{}),[bookId]:cast});
    },
    // Names this browser in the shelf's reading data, so each device keeps its own positions and sessions.
    // Without storage the id lasts as long as the page.
    deviceId() {
      /** @type {string|null} */
      let id=null;
      try { id=getLocalStorage().getItem('vn-device'); } catch {}
      if(typeof id==='string'&&/^d-[a-z0-9]{6,40}$/.test(id))return id;
      id=`d-${Date.now().toString(36)}${Math.random().toString(36).slice(2,10)}`;
      try { getLocalStorage().setItem('vn-device',id); } catch {}
      return id;
    },
  };
}
