/** Shoutcast/Icecast in-band metadata (StreamTitle, volitelně StreamUrl s obalem). */

const METADATA_INTERVAL = 16_384;

export class IcyStreamEncoder {
  private audioSinceMeta = 0;
  private pendingTitle = "";
  private currentTitle = "";
  private pendingArt = "";
  private currentArt = "";
  private hasPending = false;

  setTitle(title: string, art = ""): void {
    if (
      (title === this.pendingTitle && art === this.pendingArt && this.hasPending) ||
      (title === this.currentTitle && art === this.currentArt && !this.hasPending)
    ) {
      return;
    }
    // Projeví se v nejbližším metadata bloku — interval se nesmí rozbít,
    // jinak klient (VLC, autorádio) čte metadata jako audio a naopak.
    this.pendingTitle = title;
    this.pendingArt = art;
    this.hasPending = true;
  }

  /** Vloží audio chunk + případný metadata blok. */
  encode(audio: Buffer): Buffer[] {
    const out: Buffer[] = [];
    let offset = 0;

    while (offset < audio.length) {
      const untilMeta = METADATA_INTERVAL - this.audioSinceMeta;
      const sliceLen = Math.min(untilMeta, audio.length - offset);
      const slice = audio.subarray(offset, offset + sliceLen);
      out.push(slice);
      this.audioSinceMeta += sliceLen;
      offset += sliceLen;

      if (this.audioSinceMeta >= METADATA_INTERVAL) {
        this.audioSinceMeta = 0;
        if (this.hasPending) {
          this.currentTitle = this.pendingTitle;
          this.currentArt = this.pendingArt;
          this.pendingTitle = "";
          this.pendingArt = "";
          this.hasPending = false;
        }
        out.push(buildMetadataBlock(this.currentTitle, this.currentArt));
      }
    }

    return out;
  }
}

function buildMetadataBlock(title: string, art = ""): Buffer {
  const url = /^https?:\/\/[^\s';\u0000-\u001f]{1,200}$/.test(art) ? `StreamUrl='${art}';` : "";
  const payload = Buffer.from(`StreamTitle='${sanitize(title)}';${url}`, "utf8");
  const len = Math.min(255 * 16, Math.ceil(payload.length / 16) * 16);
  const block = Buffer.alloc(1 + len);
  block[0] = len / 16;
  payload.copy(block, 1, 0, len);
  return block;
}

/** Titulek do ICY bloku: apostrof → typografický ’ (žádné escapování), bez `;` a řídicích znaků. */
export function sanitize(s: string): string {
  // Nejdřív zkrátit; osamělá polovina surrogate páru → pryč.
  return s
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .slice(0, 240)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/['‘ʼ]/g, "’")
    .replace(/;/g, ",");
}

export function icyMetaInterval(): number {
  return METADATA_INTERVAL;
}
