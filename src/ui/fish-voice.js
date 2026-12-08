// @ts-check
/* Speaks lines through the shelf's pass-on TTS routes (src/server/tts.mjs); the key travels with each request from
 * this browser. Decoded audio is kept for a while (same text, voice, model and speed), so reading back or hearing a
 * preview again costs nothing, and the next line can be asked for while this one plays. When a shared Web Audio
 * context is supplied, playback runs through AudioBufferSourceNode so iOS Safari auto-play and async fetches do not
 * hit HTMLAudioElement autoplay blocks; otherwise it falls back to HTMLAudioElement. Services with sibling models
 * (e.g. Gemini Flash / Flash-Lite) automatically fail over on upstream 429 rate limits while cooling down the limited
 * model. */

const CACHE=24,FISH_API='https://api.fish.audio';

/** @typedef {{voice:string,key:string,model:string,speed:number,language?:string,style?:string}} FishOptions */
/** @typedef {{kind:'buffer',buffer:AudioBuffer}|{kind:'url',url:string}} CachedMedia */

/** A Fish Audio voice ID from an ID or a link to the voice's page (32 hex characters). @param {string} value */
export function fishVoiceId(value) {
  const text=value.trim(),found=/[0-9a-f]{32}/i.exec(text);
  return found?found[0].toLowerCase():/^[A-Za-z0-9_-]{1,128}$/.test(text)?text:null;
}

/** Parses a retry delay in ms from a rate-limit error (e.g. "Please retry in 53.14s."), defaulting to 60s. @param {string} message */
export function retryAfterMs(message) {
  const found=/retry in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?/i.exec(message??'');
  if(!found||(!found[1]&&!found[2]&&!found[3]&&!found[4]))return 60_000;
  const ms=(Number(found[1]||0)*3600+Number(found[2]||0)*60+Number(found[3]||0))*1000+Number(found[4]||0);
  return ms>0?Math.ceil(ms):60_000;
}

/** Normalizes a speech error for toast deduplication by stripping changing retry countdowns. @param {string} message */
export function speechErrorKey(message) {
  return String(message??'').replace(/retry in\s+[0-9a-z.]+/gi,'retry in …');
}

/**
 * onWaiting(true) when a line to speak is waiting for its audio, onWaiting(false) once it plays, fails or is stopped.
 * @param {{
 *   request?: typeof globalThis.fetch,
 *   endpoint?: string,
 *   clientSpeed?: boolean | ((model: string) => boolean),
 *   fallbackModels?: readonly string[],
 *   audioContext?: (() => AudioContext | null) | null,
 *   now?: () => number,
 *   onWaiting?: (waiting: boolean) => void,
 * }} [config]
 */
export function createFishVoice({
  request=globalThis.fetch.bind(globalThis),
  endpoint='/api/tts/fish',
  clientSpeed=false,
  fallbackModels=[],
  audioContext=null,
  now=()=>Date.now(),
  onWaiting=()=>{},
}={}) {
  /** @type {Map<string,Promise<CachedMedia>>} */
  const cache=new Map();
  /** @type {Map<string,number>} */
  const cooldowns=new Map();
  const useClientSpeed=(/** @type {string} */ model)=>typeof clientSpeed==='function'?clientSpeed(model):!!clientSpeed;
  let token=0;
  /** @type {(() => void)|null} */
  let stopPlaying=null;
  /** @type {(value:'cancel')=>void} */
  let settle=()=>{};

  /** Picks models to try: ready models in preference order, else only the one closest to clearing cooldown. @param {string} key @param {string} preferred */
  function modelsFor(key,preferred) {
    const all=[preferred,...fallbackModels.filter(model=>model!==preferred)];
    const current=now();
    /** @type {string[]} */
    const ready=[];
    /** @type {{model:string,until:number}[]} */
    const cooling=[];
    for(const model of all) {
      const until=cooldowns.get(`${key}\0${model}`)??0;
      if(until>current)cooling.push({model,until});
      else ready.push(model);
    }
    if(ready.length)return ready;
    cooling.sort((a,b)=>a.until-b.until);
    return [cooling[0].model];
  }

  /** @param {string} text @param {FishOptions} options */
  async function fetchAudio(text,options) {
    const candidates=modelsFor(options.key,options.model);
    /** @type {Error|null} */
    let lastError=null;
    for(const model of candidates) {
      const response=await request(endpoint,{
        method:'POST',
        headers:{'Content-Type':'application/json','X-TTS-Key':options.key,'X-TTS-Model':model},
        body:JSON.stringify({
          text,voice:options.voice,speed:options.speed,
          ...(options.language?{language:options.language}:{}),
          ...(options.style?{style:options.style}:{}),
        }),
      });
      if(response.ok) {
        cooldowns.delete(`${options.key}\0${model}`);
        return response;
      }
      let message='';
      try{message=(await response.json()).error;}catch{}
      const error=Object.assign(new Error(message||`HTTP ${response.status}`),{status:response.status});
      // Upstream 429 fails over to sibling models; local shelf concurrency 429 is not model-specific.
      const rateLimited=response.status===429&&fallbackModels.length>0&&!/^朗读请求过多/.test(message);
      if(!rateLimited)throw error;
      cooldowns.set(`${options.key}\0${model}`,now()+retryAfterMs(message));
      lastError=error;
    }
    throw lastError??new Error('无法朗读当前句子。');
  }

  /** @param {string} text @param {FishOptions} options @param {AudioContext|null} ctx */
  function loadMedia(text,options,ctx) {
    const id=JSON.stringify([text,options.voice,options.model,useClientSpeed(options.model)?1:options.speed,options.style??'',ctx?'buf':'url']);
    let found=cache.get(id);
    if(found){cache.delete(id);cache.set(id,found);return found;}
    found=(async()=>{
      const response=await fetchAudio(text,options);
      if(ctx) {
        const bytes=await response.arrayBuffer();
        try{return /** @type {CachedMedia} */({kind:'buffer',buffer:await ctx.decodeAudioData(bytes)});}
        catch{throw new Error('无法播放朗读音频。');}
      }
      return /** @type {CachedMedia} */({kind:'url',url:URL.createObjectURL(await response.blob())});
    })();
    found.catch(()=>cache.delete(id));
    cache.set(id,found);
    while(cache.size>CACHE) {
      const [oldest,media]=cache.entries().next().value??[];
      if(oldest===undefined)break;
      cache.delete(oldest);
      void media?.then(item=>{if(item.kind==='url')URL.revokeObjectURL(item.url);},()=>{});
    }
    return found;
  }

  return {
    /** Asks for a line ahead of time. @param {string} text @param {FishOptions} options */
    prefetch(text,options) {void loadMedia(text,options,audioContext?audioContext():null).catch(()=>{});},
    /**
     * Speaks a line; settles with 'end', 'cancel' (stopped or replaced) or the error that kept it from playing.
     * @param {string} text @param {FishOptions} options @param {number} volume 0–1
     * @returns {Promise<'end'|'cancel'|Error>}
     */
    speak(text,options,volume) {
      this.stop();
      const own=++token;
      const ctx=audioContext?audioContext():null;
      onWaiting(true);
      return new Promise(resolve=>{
        settle=resolve;
        loadMedia(text,options,ctx).then(media=>{
          if(own!==token)return;
          onWaiting(false);
          const done=(/** @type {'end'|Error} */ result)=>{
            if(own!==token)return;
            stopPlaying=null;
            settle=()=>{};
            resolve(result);
          };
          if(media.kind==='buffer'&&ctx) {
            if(ctx.state!=='running'&&ctx.state!=='closed')void ctx.resume().catch(()=>{});
            const source=ctx.createBufferSource();
            const gain=ctx.createGain();
            source.buffer=media.buffer;
            gain.gain.value=Math.max(0,Math.min(1,volume));
            if(useClientSpeed(options.model))source.playbackRate.value=Math.max(0.5,Math.min(2,options.speed||1));
            source.connect(gain).connect(ctx.destination);
            stopPlaying=()=>{
              source.onended=null;
              try{source.stop();}catch{}
              source.disconnect();
              gain.disconnect();
            };
            source.onended=()=>{
              source.disconnect();
              gain.disconnect();
              done('end');
            };
            try{source.start();}
            catch(error){
              source.disconnect();
              gain.disconnect();
              done(error instanceof Error?error:new Error(String(error)));
            }
            return;
          }
          if(media.kind!=='url'){done(new Error('无法播放朗读音频。'));return;}
          const audio=new Audio(media.url);
          audio.volume=Math.max(0,Math.min(1,volume));
          if(useClientSpeed(options.model))audio.playbackRate=Math.max(0.5,Math.min(2,options.speed||1));
          stopPlaying=()=>{audio.pause();};
          audio.onended=()=>done('end');
          audio.onerror=()=>done(new Error('无法播放朗读音频。'));
          audio.play().catch(error=>done(error instanceof Error?error:new Error(String(error))));
        },error=>{
          if(own===token){onWaiting(false);settle=()=>{};resolve(error);}
        });
      });
    },
    stop() {
      token++;
      onWaiting(false);
      if(stopPlaying){const fn=stopPlaying;stopPlaying=null;fn();}
      const resolve=settle;
      settle=()=>{};
      resolve('cancel');
    },
    /** The voice's name on Fish Audio, or null when it cannot be found. @param {string} id @param {string} key */
    async voiceName(id,key) {
      const response=await request(`${FISH_API}/model/${encodeURIComponent(id)}`,{headers:key?{Authorization:`Bearer ${key}`}:{}});
      if(response.status===404)return null;
      if(!response.ok)throw new Error(`HTTP ${response.status}`);
      const value=await response.json();
      return typeof value?.title==='string'&&value.title.trim()?value.title.trim():id;
    },
  };
}
