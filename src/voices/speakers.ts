import type { Speaker } from './types.js';

type Row = [id: string, name: string, kind: 'f' | 'm'];
const list = (table: Record<string, Row[]>): Record<string, Speaker[]> =>
  Object.fromEntries(
    Object.entries(table).map(([language, rows]) => [language, rows.map(([id, name, kind]) => ({ id, name, kind }))]),
  );

/**
 * Who can speak, by language; the first is the default. A voice made for another language speaks
 * with a heavy accent, so there is no fallback across languages.
 *
 * Fish Audio: only voices published by Fish Official. Much of the public library imitates real
 * people or characters, which is not something to ship as a default.
 */
export const FISH_SPEAKERS = list({
  en: [
    ['1c8ce946e6c847e6a3b32a88cce2a1e4', 'Clara', 'f'],
    ['a47bfeff3bc1493cb92a04c8fe4eb762', 'Owen', 'm'],
    ['ea43bb2019214265a675f69fe4bcc14e', 'Nora', 'f'],
  ],
  ja: [
    ['35c8e5ae5239435f8d9c26c86802b86d', '美咲', 'f'],
    ['d738c70d206149e69f8e3b6fc8af9d96', 'じん', 'm'],
    ['b2d9d8db057042688a5e318b8f405bc2', 'きょうこ', 'f'],
    ['97eda32449cf443bbc4b8782853ca554', 'あかり', 'f'],
    ['59a78821a8924989b70d2a63d588e8eb', 'まこと', 'm'],
    ['88b4365cf39d46e980f07cce0dab0478', '結衣', 'f'],
  ],
  zh: [
    ['74c6aba5cbf94a15bbdc547ffce5cb38', '语彤', 'f'],
    ['5d29a99739c14d4ca3e4fe42193105b2', '梓轩', 'm'],
    ['91ec588cf8ef443a9c0d5b21d0c1fa36', '詩涵 (zh-TW)', 'f'],
    ['1e85fd1e0d3e4cc2b79fbca800e7e3fe', '承翰 (zh-TW)', 'm'],
  ],
  ko: [
    ['96ed4e3f47334430b990df471d0a0268', '하윤', 'f'],
    ['7e81718fea7a4eacbd0ce650e457500f', '민수', 'm'],
  ],
  es: [
    ['3f065d660212478a9c697fa965b4d098', 'Carmen (es-ES)', 'f'],
    ['1bd666ea8ada44c789e0fec21cf78f33', 'Pablo (es-ES)', 'm'],
    ['ec0718028a2445fb9be8e8bfb56a0150', 'Rodrigo (es-MX)', 'm'],
    ['fb9d5855f185451983404deb10788ad4', 'Isabela (es-CO)', 'f'],
  ],
  pt: [
    ['0e26d2df0d0848e3b34099bfb55fd6ea', 'Beatriz (pt-BR)', 'f'],
    ['0ffee1af32254090b3630823baade12b', 'Rafael (pt-BR)', 'm'],
    ['5f2350f72d864ba0915668843dd1a584', 'Matilde (pt-PT)', 'f'],
  ],
  fr: [
    ['10a3a20742114a4ea6dd441e7591850f', 'Manon', 'f'],
    ['f69bca092b674168a8d02d61ca20943c', 'Lucas', 'm'],
    ['d70152e86d894abdbe476f6aa732986e', 'Léa (fr-CA)', 'f'],
  ],
  de: [
    ['3937b44b604249f18b94913daef94043', 'Lena', 'f'],
    ['7b7c88bf825a4ab3bca27d55c26ddf16', 'Leon', 'm'],
    ['e5fb46af69e0481fa0d2d0f209b07ae2', 'Valentina (de-AT)', 'f'],
  ],
});

export const GPT_LIVE_SPEAKERS = list({
  en: [
    ['gleam', 'Gleam (US)', 'f'],
    ['meridian', 'Meridian (US)', 'm'],
    ['halo', 'Halo (UK)', 'f'],
    ['vesper', 'Vesper (UK)', 'm'],
    ['willow', 'Willow (Ireland)', 'f'],
    ['stone', 'Stone (Ireland)', 'm'],
    ['pearl', 'Pearl (Australia)', 'f'],
    ['ripple', 'Ripple (Australia)', 'm'],
  ],
  ja: [
    ['harema', 'Harema', 'f'],
    ['shida', 'Shida', 'm'],
  ],
  ko: [['noeul', 'Noeul', 'f']],
  es: [
    ['luciernaga', 'Luciérnaga (México)', 'f'],
    ['destello', 'Destello (México)', 'm'],
    ['calandria', 'Calandria (Argentina)', 'f'],
    ['compas', 'Compás (Argentina)', 'm'],
  ],
  pt: [
    ['bossa', 'Bossa (Brasil)', 'f'],
    ['tempo', 'Tempo (Brasil)', 'm'],
  ],
  de: [
    ['nuri', 'Nuri', 'f'],
    ['flitz', 'Flitz', 'm'],
  ],
  fr: [
    ['brise', 'Brise', 'f'],
    ['sillage', 'Sillage', 'm'],
  ],
});

/** The chosen speaker if it belongs to the language, else the configured one, else the default. */
export function pickSpeaker(
  speakers: Record<string, Speaker[]>,
  language: string,
  chosen?: string,
  configured?: string,
): string | undefined {
  const own = speakers[language] ?? [];
  return own.find((s) => s.id === chosen)?.id ?? configured ?? own[0]?.id;
}
