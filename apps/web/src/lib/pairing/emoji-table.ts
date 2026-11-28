/**
 * The Matrix Client-Server API v1.13 `m.sas.v1` emoji table (architecture 4.5.2): index 0-63.
 * Source: matrix-org/matrix-spec `data-definitions/sas-emoji.json` (Apache-2.0). The English
 * `name` is the spec's `description`; `ja` is the spec's Japanese translation. Both devices
 * show the number, the emoji and the name from this table only: device names and relay
 * strings never take part in the comparison.
 */
export interface SasEmoji {
  readonly emoji: string;
  readonly name: string;
  readonly ja: string;
}

export const SAS_EMOJI: readonly SasEmoji[] = [
  { emoji: "\uD83D\uDC36", name: "Dog", ja: "犬" },
  { emoji: "\uD83D\uDC31", name: "Cat", ja: "猫" },
  { emoji: "\uD83E\uDD81", name: "Lion", ja: "ライオン" },
  { emoji: "\uD83D\uDC0E", name: "Horse", ja: "馬" },
  { emoji: "\uD83E\uDD84", name: "Unicorn", ja: "ユニコーン" },
  { emoji: "\uD83D\uDC37", name: "Pig", ja: "ブタ" },
  { emoji: "\uD83D\uDC18", name: "Elephant", ja: "ゾウ" },
  { emoji: "\uD83D\uDC30", name: "Rabbit", ja: "うさぎ" },
  { emoji: "\uD83D\uDC3C", name: "Panda", ja: "パンダ" },
  { emoji: "\uD83D\uDC13", name: "Rooster", ja: "ニワトリ" },
  { emoji: "\uD83D\uDC27", name: "Penguin", ja: "ペンギン" },
  { emoji: "\uD83D\uDC22", name: "Turtle", ja: "亀" },
  { emoji: "\uD83D\uDC1F", name: "Fish", ja: "魚" },
  { emoji: "\uD83D\uDC19", name: "Octopus", ja: "たこ" },
  { emoji: "\uD83E\uDD8B", name: "Butterfly", ja: "ちょうちょ" },
  { emoji: "\uD83C\uDF37", name: "Flower", ja: "花" },
  { emoji: "\uD83C\uDF33", name: "Tree", ja: "木" },
  { emoji: "\uD83C\uDF35", name: "Cactus", ja: "サボテン" },
  { emoji: "\uD83C\uDF44", name: "Mushroom", ja: "きのこ" },
  { emoji: "\uD83C\uDF0F", name: "Globe", ja: "地球" },
  { emoji: "\uD83C\uDF19", name: "Moon", ja: "月" },
  { emoji: "\u2601\uFE0F", name: "Cloud", ja: "雲" },
  { emoji: "\uD83D\uDD25", name: "Fire", ja: "炎" },
  { emoji: "\uD83C\uDF4C", name: "Banana", ja: "バナナ" },
  { emoji: "\uD83C\uDF4E", name: "Apple", ja: "リンゴ" },
  { emoji: "\uD83C\uDF53", name: "Strawberry", ja: "いちご" },
  { emoji: "\uD83C\uDF3D", name: "Corn", ja: "とうもろこし" },
  { emoji: "\uD83C\uDF55", name: "Pizza", ja: "ピザ" },
  { emoji: "\uD83C\uDF82", name: "Cake", ja: "ケーキ" },
  { emoji: "\u2764\uFE0F", name: "Heart", ja: "ハート" },
  { emoji: "\uD83D\uDE00", name: "Smiley", ja: "スマイル" },
  { emoji: "\uD83E\uDD16", name: "Robot", ja: "ロボット" },
  { emoji: "\uD83C\uDFA9", name: "Hat", ja: "帽子" },
  { emoji: "\uD83D\uDC53", name: "Glasses", ja: "めがね" },
  { emoji: "\uD83D\uDD27", name: "Spanner", ja: "スパナ" },
  { emoji: "\uD83C\uDF85", name: "Santa", ja: "サンタ" },
  { emoji: "\uD83D\uDC4D", name: "Thumbs Up", ja: "いいね" },
  { emoji: "\u2602\uFE0F", name: "Umbrella", ja: "傘" },
  { emoji: "\u231B", name: "Hourglass", ja: "砂時計" },
  { emoji: "\u23F0", name: "Clock", ja: "時計" },
  { emoji: "\uD83C\uDF81", name: "Gift", ja: "ギフト" },
  { emoji: "\uD83D\uDCA1", name: "Light Bulb", ja: "電球" },
  { emoji: "\uD83D\uDCD5", name: "Book", ja: "本" },
  { emoji: "\u270F\uFE0F", name: "Pencil", ja: "鉛筆" },
  { emoji: "\uD83D\uDCCE", name: "Paperclip", ja: "クリップ" },
  { emoji: "\u2702\uFE0F", name: "Scissors", ja: "はさみ" },
  { emoji: "\uD83D\uDD12", name: "Lock", ja: "錠前" },
  { emoji: "\uD83D\uDD11", name: "Key", ja: "鍵" },
  { emoji: "\uD83D\uDD28", name: "Hammer", ja: "金槌" },
  { emoji: "\u260E\uFE0F", name: "Telephone", ja: "電話機" },
  { emoji: "\uD83C\uDFC1", name: "Flag", ja: "旗" },
  { emoji: "\uD83D\uDE82", name: "Train", ja: "電車" },
  { emoji: "\uD83D\uDEB2", name: "Bicycle", ja: "自転車" },
  { emoji: "\u2708\uFE0F", name: "Aeroplane", ja: "飛行機" },
  { emoji: "\uD83D\uDE80", name: "Rocket", ja: "ロケット" },
  { emoji: "\uD83C\uDFC6", name: "Trophy", ja: "トロフィー" },
  { emoji: "\u26BD", name: "Ball", ja: "ボール" },
  { emoji: "\uD83C\uDFB8", name: "Guitar", ja: "ギター" },
  { emoji: "\uD83C\uDFBA", name: "Trumpet", ja: "トランペット" },
  { emoji: "\uD83D\uDD14", name: "Bell", ja: "ベル" },
  { emoji: "\u2693", name: "Anchor", ja: "いかり" },
  { emoji: "\uD83C\uDFA7", name: "Headphones", ja: "ヘッドホン" },
  { emoji: "\uD83D\uDCC1", name: "Folder", ja: "フォルダー" },
  { emoji: "\uD83D\uDCCC", name: "Pin", ja: "ピン" },
];
