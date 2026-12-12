import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** 追記されていくファイルを、前回の続きから、書き終わった行だけ読む。 */
export class Tail {
  constructor(path) {
    this.path = path;
    this.restart();
  }

  restart() {
    this.offset = 0;
    this.rest = Buffer.alloc(0);
  }

  /** 増えた分の行を Buffer で返す。なければ null。ファイルが短くなっていたら onRestart を呼び、先頭から読む。 */
  read(onRestart) {
    const fd = openSync(this.path, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size < this.offset) {
        this.restart();
        onRestart();
      }
      if (size === this.offset) return null;
      const chunk = Buffer.alloc(size - this.offset);
      const read = readSync(fd, chunk, 0, chunk.length, this.offset);
      this.offset += read;
      const data = Buffer.concat([this.rest, chunk.subarray(0, read)]);
      const end = data.lastIndexOf(0x0a);
      // 書きかけの最終行は次回に回す。
      this.rest = Buffer.from(data.subarray(end + 1));
      return end < 0 ? null : data.subarray(0, end);
    } finally {
      closeSync(fd);
    }
  }
}
