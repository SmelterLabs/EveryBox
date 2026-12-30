export interface EmoticonRule {
  token: string
  emoji: string
}

export interface EmoticonTextMatch {
  token: string
  emoji: string
  startIndex: number
  endIndex: number
}

export interface EmoticonDomMatch {
  textNode: Text
  startOffset: number
  endOffset: number
  token: string
  emoji: string
}

export type EmojiCategoryId =
  | 'smileys'
  | 'gestures'
  | 'nature'
  | 'food'
  | 'activities'
  | 'travel'
  | 'objects'
  | 'symbols'

export interface EmojiCategory {
  id: EmojiCategoryId
  label: string
  icon: string
}

export interface EmojiEntry {
  emoji: string
  name: string
  category: EmojiCategoryId
  keywords: string[]
}

export const RECENT_EMOJIS_STORAGE_KEY = 'everybox:recentEmojis'
export const MAX_RECENT_EMOJIS = 16

/**
 * Unambiguous ASCII emoticons ordered longest-token-first so multi-character
 * tokens (e.g., `>:-(` or `O:-)`) always win over shorter suffixes (`:(`, `:)`).
 * Ambiguous tokens such as `8)`, `B)`, `(y)`, `(n)` are intentionally excluded.
 */
export const EMOTICON_RULES: readonly EmoticonRule[] = [
  // 4-char tokens
  { token: '>:-(' , emoji: '😠' },
  { token: 'O:-)', emoji: '😇' },
  { token: ":'-(", emoji: '😢' },
  // 3-char tokens
  { token: ':-)', emoji: '🙂' },
  { token: ':-D', emoji: '😄' },
  { token: ';-)', emoji: '😉' },
  { token: ':-(', emoji: '🙁' },
  { token: ":'(", emoji: '😢' },
  { token: ':-P', emoji: '😛' },
  { token: ':-p', emoji: '😛' },
  { token: ';-P', emoji: '😜' },
  { token: ';-p', emoji: '😜' },
  { token: ':-O', emoji: '😮' },
  { token: ':-o', emoji: '😮' },
  { token: ':-/', emoji: '😕' },
  { token: ':-\\', emoji: '😕' },
  { token: ':-|', emoji: '😐' },
  { token: ':-*', emoji: '😘' },
  { token: '>:(', emoji: '😠' },
  { token: 'O:)', emoji: '😇' },
  { token: 'B-)', emoji: '😎' },
  { token: '</3', emoji: '💔' },
  { token: '^_^', emoji: '😊' },
  // 2-char tokens
  { token: ':)', emoji: '🙂' },
  { token: '=)', emoji: '🙂' },
  { token: ':D', emoji: '😄' },
  { token: '=D', emoji: '😄' },
  { token: ';)', emoji: '😉' },
  { token: ':(', emoji: '🙁' },
  { token: '=(', emoji: '🙁' },
  { token: ':P', emoji: '😛' },
  { token: ':p', emoji: '😛' },
  { token: ';P', emoji: '😜' },
  { token: ';p', emoji: '😜' },
  { token: ':O', emoji: '😮' },
  { token: ':o', emoji: '😮' },
  { token: ':/', emoji: '😕' },
  { token: ':\\', emoji: '😕' },
  { token: ':|', emoji: '😐' },
  { token: ':*', emoji: '😘' },
  { token: '<3', emoji: '❤️' }
]

const VALID_PRECEDING_CHARS = new Set([' ', '\u00a0', '\t', '\n', '\r', '(', '[', '{', '"', "'"])

const SKIP_CONVERSION_ANCESTOR_TAGS = new Set(['CODE', 'PRE', 'A'])

const BLOCK_BOUNDARY_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'UL',
  'OL',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TD',
  'TH',
  'TR',
  'TABLE',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'PRE',
  'HR'
])

export function isValidEmoticonBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || ch === '' || VALID_PRECEDING_CHARS.has(ch)
}

/**
 * Checks whether `text` immediately preceding the caret ends with a supported
 * emoticon preceded by start-of-text, whitespace, or an opening delimiter.
 * Optionally accepts `precedingChar` for the character immediately before `text`
 * in the same inline block (e.g., when a text node follows an inline element).
 */
export function matchEmoticonBeforeCaret(
  textBeforeCaret: string,
  precedingChar?: string
): EmoticonTextMatch | null {
  if (!textBeforeCaret) return null

  for (const rule of EMOTICON_RULES) {
    if (!textBeforeCaret.endsWith(rule.token)) continue
    const startIndex = textBeforeCaret.length - rule.token.length
    const charBefore = startIndex > 0 ? textBeforeCaret[startIndex - 1] : precedingChar
    if (isValidEmoticonBoundaryChar(charBefore)) {
      return {
        token: rule.token,
        emoji: rule.emoji,
        startIndex,
        endIndex: textBeforeCaret.length
      }
    }
  }

  return null
}

/**
 * Returns true if `node` sits inside a `<code>`, `<pre>`, or `<a>` element
 * within `editorRoot`.
 */
export function isInsideSkippedEmoticonContext(node: Node | null, editorRoot: HTMLElement): boolean {
  let cur: Node | null = node
  while (cur && cur !== editorRoot) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      const tag = (cur as Element).tagName.toUpperCase()
      if (SKIP_CONVERSION_ANCESTOR_TAGS.has(tag)) return true
    }
    cur = cur.parentNode
  }
  return false
}

type TrailingInlineProbe =
  | { kind: 'char'; char: string }
  | { kind: 'break' }
  | { kind: 'empty' }

/**
 * Walks `node` right-to-left to find the last visible character or line/block break.
 * Treating a trailing `<br>` inside an inline element (e.g. `<b>foo<br></b>:)`) as a
 * line boundary avoids misclassifying the following emoticon as mid-word.
 */
function probeTrailingInlineNode(node: Node): TrailingInlineProbe {
  if (node.nodeType === Node.TEXT_NODE) {
    const val = node.nodeValue || ''
    return val.length > 0 ? { kind: 'char', char: val[val.length - 1] } : { kind: 'empty' }
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return { kind: 'empty' }

  const el = node as Element
  const tag = el.tagName.toUpperCase()
  if (tag === 'BR' || BLOCK_BOUNDARY_TAGS.has(tag)) return { kind: 'break' }

  for (let child: Node | null = el.lastChild; child; child = child.previousSibling) {
    const result = probeTrailingInlineNode(child)
    if (result.kind !== 'empty') return result
  }
  return { kind: 'empty' }
}

/**
 * Finds the last character before `textNode` within the same inline flow
 * (stopping at `<br>`, block-level elements, or `editorRoot`).
 * Returns `undefined` when `textNode` starts a line/block.
 */
function findPrecedingInlineChar(textNode: Text, editorRoot: HTMLElement): string | undefined {
  let cur: Node | null = textNode
  while (cur && cur !== editorRoot) {
    let sibling: Node | null = cur.previousSibling
    while (sibling) {
      const probe = probeTrailingInlineNode(sibling)
      if (probe.kind === 'char') return probe.char
      if (probe.kind === 'break') return undefined
      sibling = sibling.previousSibling
    }

    const parent: Node | null = cur.parentNode
    if (!parent || parent === editorRoot) return undefined
    if (parent.nodeType === Node.ELEMENT_NODE && BLOCK_BOUNDARY_TAGS.has((parent as Element).tagName.toUpperCase())) {
      return undefined
    }
    cur = parent
  }
  return undefined
}

/**
 * Resolves a collapsed selection range inside `editorRoot` to a matching
 * emoticon immediately before the caret, or `null` if none applies.
 */
export function findEmoticonMatchAtRange(
  editorRoot: HTMLElement,
  range: Range
): EmoticonDomMatch | null {
  if (!range.collapsed) return null
  if (!editorRoot.contains(range.startContainer)) return null
  if (isInsideSkippedEmoticonContext(range.startContainer, editorRoot)) return null

  let textNode: Text | null = null
  let caretOffset = 0

  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    textNode = range.startContainer as Text
    caretOffset = range.startOffset
  } else if (range.startContainer.nodeType === Node.ELEMENT_NODE && range.startOffset > 0) {
    const prev = range.startContainer.childNodes[range.startOffset - 1]
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      textNode = prev as Text
      caretOffset = (textNode.nodeValue || '').length
    }
  }

  if (!textNode || caretOffset <= 0) return null
  if (isInsideSkippedEmoticonContext(textNode, editorRoot)) return null

  const textBeforeCaret = (textNode.nodeValue || '').slice(0, caretOffset)
  const precedingChar = findPrecedingInlineChar(textNode, editorRoot)
  const match = matchEmoticonBeforeCaret(textBeforeCaret, precedingChar)
  if (!match) return null

  return {
    textNode,
    startOffset: match.startIndex,
    endOffset: match.endIndex,
    token: match.token,
    emoji: match.emoji
  }
}

/**
 * Replaces `range` inside `editorRoot` with `text` using `document.execCommand('insertText')`
 * so native browser Undo (`Ctrl+Z`) keeps working, falling back cleanly to DOM Range
 * manipulation when `execCommand` is unavailable (e.g., in jsdom tests).
 * Returns the collapsed caret Range immediately after the inserted text.
 */
export function replaceRangeWithText(
  editorRoot: HTMLElement,
  range: Range,
  text: string
): Range | null {
  const doc = editorRoot.ownerDocument
  const win = doc.defaultView
  const sel = win?.getSelection() ?? null

  if (sel) {
    sel.removeAllRanges()
    sel.addRange(range)
  }

  let inserted = false
  if (typeof doc.execCommand === 'function') {
    try {
      inserted = doc.execCommand('insertText', false, text)
    } catch {
      inserted = false
    }
  }

  if (inserted) {
    if (sel && sel.rangeCount > 0 && editorRoot.contains(sel.anchorNode)) {
      return sel.getRangeAt(0).cloneRange()
    }
    return null
  }

  // Fallback for environments without execCommand (such as jsdom)
  let afterRange: Range
  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE
  ) {
    const textNode = range.startContainer as Text
    const start = range.startOffset
    const deleteCount = range.endOffset - start
    textNode.replaceData(start, deleteCount, text)
    afterRange = doc.createRange()
    afterRange.setStart(textNode, start + text.length)
    afterRange.collapse(true)
  } else {
    range.deleteContents()
    const insertedNode = doc.createTextNode(text)
    range.insertNode(insertedNode)
    afterRange = doc.createRange()
    afterRange.setStart(insertedNode, text.length)
    afterRange.collapse(true)
  }

  if (sel) {
    sel.removeAllRanges()
    sel.addRange(afterRange)
  }
  return afterRange.cloneRange()
}

export const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  { id: 'smileys', label: 'Smileys & Emotion', icon: '😀' },
  { id: 'gestures', label: 'Gestures & People', icon: '👋' },
  { id: 'nature', label: 'Animals & Nature', icon: '🌿' },
  { id: 'food', label: 'Food & Drink', icon: '☕' },
  { id: 'activities', label: 'Celebration & Activities', icon: '🎉' },
  { id: 'travel', label: 'Travel & Places', icon: '🚀' },
  { id: 'objects', label: 'Work & Objects', icon: '💡' },
  { id: 'symbols', label: 'Symbols & Hearts', icon: '❤️' }
]

type RawEmojiTuple = [emoji: string, name: string, keywords: string]

function buildEntries(category: EmojiCategoryId, items: readonly RawEmojiTuple[]): EmojiEntry[] {
  return items.map(([emoji, name, keywords]) => ({
    emoji,
    name,
    category,
    keywords: keywords ? keywords.split(' ') : []
  }))
}

const SMILEYS_RAW: readonly RawEmojiTuple[] = [
  ['😀', 'Grinning Face', 'smile happy grin joy cheerful'],
  ['😃', 'Grinning Face with Big Eyes', 'smile happy excited grin'],
  ['😄', 'Grinning Face with Smiling Eyes', 'smile happy laugh grin joy'],
  ['😁', 'Beaming Face with Smiling Eyes', 'smile grin beam happy teeth'],
  ['😆', 'Grinning Squinting Face', 'laugh haha lol happy'],
  ['😅', 'Grinning Face with Sweat', 'relief phew nervous laugh awkward'],
  ['🤣', 'Rolling on the Floor Laughing', 'laugh rofl lol hilarious lmao'],
  ['😂', 'Face with Tears of Joy', 'laugh cry lol funny hilarious'],
  ['🙂', 'Slightly Smiling Face', 'smile gentle polite happy'],
  ['🙃', 'Upside-Down Face', 'silly sarcasm irony playful'],
  ['🫠', 'Melting Face', 'melt embarrassed hot cringe'],
  ['😉', 'Winking Face', 'wink flirt playful joke'],
  ['😊', 'Smiling Face with Smiling Eyes', 'blush smile warm happy pleased'],
  ['😇', 'Smiling Face with Halo', 'angel innocent blessed halo good'],
  ['🥰', 'Smiling Face with Hearts', 'love adore warm affection'],
  ['😍', 'Smiling Face with Heart-Eyes', 'love crush heart eyes adore'],
  ['🤩', 'Star-Struck', 'wow amazed excited star eyes'],
  ['😘', 'Face Blowing a Kiss', 'kiss love affection thank'],
  ['😗', 'Kissing Face', 'kiss smooch affection'],
  ['😚', 'Kissing Face with Closed Eyes', 'kiss blush sweet'],
  ['😋', 'Face Savoring Food', 'yum delicious tasty tongue'],
  ['😛', 'Face with Tongue', 'tongue playful silly cheeky'],
  ['😜', 'Winking Face with Tongue', 'wink tongue silly crazy joke'],
  ['🤪', 'Zany Face', 'crazy goofy silly wild'],
  ['😝', 'Squinting Face with Tongue', 'tongue silly playful'],
  ['🤑', 'Money-Mouth Face', 'money rich cash dollar'],
  ['🤗', 'Smiling Face with Open Hands', 'hug warm welcome support'],
  ['🤭', 'Face with Hand Over Mouth', 'oops giggle shy surprise'],
  ['🫢', 'Face with Open Eyes and Hand Over Mouth', 'gasp omg shocked oops'],
  ['🫣', 'Face with Peeking Eye', 'peek nervous shy suspense'],
  ['🤫', 'Shushing Face', 'shh quiet secret hush'],
  ['🤔', 'Thinking Face', 'think hmm wonder curious ponder'],
  ['🫡', 'Saluting Face', 'salute yes sir respect ayeroger'],
  ['🤐', 'Zipper-Mouth Face', 'quiet secret zip mute'],
  ['🤨', 'Face with Raised Eyebrow', 'skeptical doubt suspicious hmm'],
  ['😐', 'Neutral Face', 'neutral meh blank straight'],
  ['😑', 'Expressionless Face', 'blank deadpan flat unimpressed'],
  ['😶', 'Face Without Mouth', 'speechless silent mute'],
  ['😏', 'Smirking Face', 'smirk sly smug cheeky'],
  ['😒', 'Unamused Face', 'unamused annoyed meh sideeye'],
  ['🙄', 'Face with Rolling Eyes', 'eyeroll annoyed whatever ugh'],
  ['😬', 'Grimacing Face', 'awkward cringe yikes nervous'],
  ['😮‍💨', 'Face Exhaling', 'sigh relief exhale tired'],
  ['😌', 'Relieved Face', 'relieved calm peaceful zen'],
  ['😔', 'Pensive Face', 'sad thoughtful sorry down'],
  ['😪', 'Sleepy Face', 'sleepy tired drowsy'],
  ['🤤', 'Drooling Face', 'drool yummy hungry craving'],
  ['😴', 'Sleeping Face', 'sleep tired zzz nap'],
  ['😷', 'Face with Medical Mask', 'sick mask ill health'],
  ['🤒', 'Face with Thermometer', 'sick fever ill unwell'],
  ['🤕', 'Face with Head-Bandage', 'hurt injured ouch'],
  ['🤢', 'Nauseated Face', 'sick gross green ill'],
  ['🤧', 'Sneezing Face', 'sneeze cold allergy tissue'],
  ['🥵', 'Hot Face', 'hot heat sweating spicy'],
  ['🥶', 'Cold Face', 'cold freezing chilly'],
  ['😵', 'Face with Crossed-Out Eyes', 'dizzy stunned overwhelmed'],
  ['🤯', 'Exploding Head', 'mind blown shocked amazed boom'],
  ['🤠', 'Cowboy Hat Face', 'cowboy yeehaw western'],
  ['🥳', 'Partying Face', 'party celebrate birthday hooray woo'],
  ['🥸', 'Disguised Face', 'disguise incognito glasses mustache'],
  ['😎', 'Smiling Face with Sunglasses', 'cool shades awesome chill'],
  ['🤓', 'Nerd Face', 'nerd geek smart glasses study'],
  ['🧐', 'Face with Monocle', 'inspect analyze fancy curious'],
  ['😕', 'Confused Face', 'confused unsure puzzled'],
  ['😟', 'Worried Face', 'worried anxious concerned'],
  ['🙁', 'Slightly Frowning Face', 'frown sad unhappy'],
  ['😮', 'Face with Open Mouth', 'surprised wow oh shocked'],
  ['😯', 'Hushed Face', 'surprised quiet stunned'],
  ['😲', 'Astonished Face', 'shocked amazed gasp wow'],
  ['😳', 'Flushed Face', 'blush embarrassed shocked'],
  ['🥺', 'Pleading Face', 'please puppy eyes cute beg'],
  ['🥹', 'Face Holding Back Tears', 'touched grateful emotional proud'],
  ['😦', 'Frowning Face with Open Mouth', 'oh no worried shock'],
  ['😨', 'Fearful Face', 'scared afraid fear'],
  ['😰', 'Anxious Face with Sweat', 'nervous stressed worried sweat'],
  ['😢', 'Crying Face', 'cry sad tear'],
  ['😭', 'Loudly Crying Face', 'sob cry sad tears emotional'],
  ['😱', 'Face Screaming in Fear', 'scream omg terrified shock'],
  ['😤', 'Face with Steam From Nose', 'frustrated hmph determined'],
  ['😡', 'Enraged Face', 'angry mad furious'],
  ['😠', 'Angry Face', 'angry mad upset grumpy'],
  ['🤬', 'Face with Symbols on Mouth', 'curse swear furious mad'],
  ['😈', 'Smiling Face with Horns', 'devil mischievous cheeky'],
  ['💀', 'Skull', 'dead laughing skeleton rip'],
  ['💩', 'Pile of Poo', 'poop funny silly'],
  ['🤡', 'Clown Face', 'clown silly joke'],
  ['👻', 'Ghost', 'ghost spooky boo halloween'],
  ['👽', 'Alien', 'alien ufo space'],
  ['🤖', 'Robot', 'robot ai bot automation tech']
]

const GESTURES_RAW: readonly RawEmojiTuple[] = [
  ['👋', 'Waving Hand', 'wave hello hi bye greetings'],
  ['🤚', 'Raised Back of Hand', 'hand stop backhand'],
  ['🖐️', 'Hand with Fingers Splayed', 'hand five stop hi'],
  ['✋', 'Raised Hand', 'stop highfive halt hand'],
  ['🖖', 'Vulcan Salute', 'spock startrek live long prosper'],
  ['👌', 'OK Hand', 'ok okay perfect nice good'],
  ['🤌', 'Pinched Fingers', 'italian chef kiss gesture'],
  ['🤏', 'Pinching Hand', 'tiny small little bit'],
  ['✌️', 'Victory Hand', 'peace victory two'],
  ['🤞', 'Crossed Fingers', 'luck hope wish fingers crossed'],
  ['🫰', 'Hand with Index Finger and Thumb Crossed', 'snap love money finger heart'],
  ['🤟', 'Love-You Gesture', 'love rock sign'],
  ['🤘', 'Sign of the Horns', 'rock metal party awesome'],
  ['🤙', 'Call Me Hand', 'call shaka chill phone'],
  ['👈', 'Backhand Index Pointing Left', 'point left arrow'],
  ['👉', 'Backhand Index Pointing Right', 'point right arrow'],
  ['👆', 'Backhand Index Pointing Up', 'point up above'],
  ['👇', 'Backhand Index Pointing Down', 'point down below'],
  ['☝️', 'Index Pointing Up', 'point one idea wait'],
  ['👍', 'Thumbs Up', 'thumbs up yes approve good agree like'],
  ['👎', 'Thumbs Down', 'thumbs down no dislike disagree'],
  ['✊', 'Raised Fist', 'fist power solidarity'],
  ['👊', 'Oncoming Fist', 'fistbump punch bro'],
  ['🤛', 'Left-Facing Fist', 'fistbump left'],
  ['🤜', 'Right-Facing Fist', 'fistbump right'],
  ['👏', 'Clapping Hands', 'clap applause bravo congrats'],
  ['🙌', 'Raising Hands', 'hooray celebrate praise yay'],
  ['🫶', 'Heart Hands', 'hands heart love appreciate care'],
  ['👐', 'Open Hands', 'open hug jazz hands'],
  ['🤝', 'Handshake', 'deal agree partner welcome meeting'],
  ['🙏', 'Folded Hands', 'thanks thank you please pray grateful'],
  ['✍️', 'Writing Hand', 'write note sign pen'],
  ['💪', 'Flexed Biceps', 'strong muscle gym power flex'],
  ['👀', 'Eyes', 'eyes look see watching review'],
  ['🧠', 'Brain', 'brain smart idea think mind'],
  ['🤷', 'Person Shrugging', 'shrug dunno idk whatever'],
  ['🤦', 'Person Facepalming', 'facepalm doh sigh oops'],
  ['🙋', 'Person Raising Hand', 'question volunteer me raise hand'],
  ['💁', 'Person Tipping Hand', 'help info sassy assistant'],
  ['🙇', 'Person Bowing', 'sorry bow respect apologize'],
  ['🧑‍💻', 'Technologist', 'developer coding laptop engineer work'],
  ['🧑‍🤝‍🧑', 'People Holding Hands', 'team friends together'],
  ['👥', 'Busts in Silhouette', 'team group people users'],
  ['🗣️', 'Speaking Head', 'speak talk announce voice']
]

const NATURE_RAW: readonly RawEmojiTuple[] = [
  ['🐶', 'Dog Face', 'dog puppy pet woof'],
  ['🐱', 'Cat Face', 'cat kitty pet meow'],
  ['🦊', 'Fox', 'fox clever animal'],
  ['🐻', 'Bear', 'bear animal cute'],
  ['🐼', 'Panda', 'panda bear cute'],
  ['🦁', 'Lion', 'lion king brave'],
  ['🦄', 'Unicorn', 'unicorn magic rare startup'],
  ['🐝', 'Honeybee', 'bee busy honey bug'],
  ['🦋', 'Butterfly', 'butterfly nature spring'],
  ['🐛', 'Bug', 'bug insect issue software'],
  ['🐢', 'Turtle', 'turtle slow steady'],
  ['🐙', 'Octopus', 'octopus sea ocean'],
  ['🐳', 'Spouting Whale', 'whale ocean sea'],
  ['🐬', 'Dolphin', 'dolphin ocean smart'],
  ['🦉', 'Owl', 'owl wise night'],
  ['🦅', 'Eagle', 'eagle bird fly'],
  ['🐾', 'Paw Prints', 'paw pet animal tracks'],
  ['💐', 'Bouquet', 'flowers gift thank bouquet'],
  ['🌹', 'Rose', 'rose flower love'],
  ['🌻', 'Sunflower', 'sunflower sunny bright'],
  ['🌸', 'Cherry Blossom', 'blossom spring pink flower'],
  ['🌱', 'Seedling', 'grow sprout plant start new'],
  ['🌿', 'Herb', 'leaf green plant fresh nature'],
  ['🍀', 'Four Leaf Clover', 'luck lucky clover green'],
  ['🍁', 'Maple Leaf', 'autumn fall leaf canada'],
  ['🌴', 'Palm Tree', 'beach vacation tropical'],
  ['☀️', 'Sun', 'sun sunny warm bright morning'],
  ['🌙', 'Crescent Moon', 'moon night evening sleep'],
  ['⭐', 'Star', 'star favorite highlight gold'],
  ['🌟', 'Glowing Star', 'star shine awesome sparkle'],
  ['🌈', 'Rainbow', 'rainbow colorful hope'],
  ['☁️', 'Cloud', 'cloud weather sky'],
  ['⚡', 'High Voltage', 'lightning fast bolt energy zap'],
  ['❄️', 'Snowflake', 'snow winter cold freeze'],
  ['🔥', 'Fire', 'fire hot lit flame awesome trending'],
  ['💧', 'Droplet', 'water drop sweat'],
  ['🌊', 'Water Wave', 'ocean wave surf beach'],
  ['🌍', 'Globe Showing Europe-Africa', 'earth world global planet']
]

const FOOD_RAW: readonly RawEmojiTuple[] = [
  ['☕', 'Hot Beverage', 'coffee cafe morning espresso mug tea'],
  ['🍵', 'Teacup Without Handle', 'tea matcha green drink'],
  ['🧋', 'Bubble Tea', 'boba tea drink'],
  ['🍺', 'Beer Mug', 'beer drink pub cheers'],
  ['🍻', 'Clinking Beer Mugs', 'cheers beer celebration drinks'],
  ['🍷', 'Wine Glass', 'wine drink dinner'],
  ['🥂', 'Clinking Glasses', 'cheers champagne toast celebrate'],
  ['🍾', 'Bottle with Popping Cork', 'champagne party celebrate launch'],
  ['🍸', 'Cocktail Glass', 'cocktail drink happy hour'],
  ['🥤', 'Cup with Straw', 'soda drink smoothie'],
  ['🍎', 'Red Apple', 'apple fruit healthy'],
  ['🍌', 'Banana', 'banana fruit'],
  ['🍓', 'Strawberry', 'strawberry berry fruit'],
  ['🥑', 'Avocado', 'avocado healthy food'],
  ['🥗', 'Green Salad', 'salad healthy lunch'],
  ['🍕', 'Pizza', 'pizza slice food lunch dinner'],
  ['🍔', 'Hamburger', 'burger food lunch'],
  ['🍟', 'French Fries', 'fries fast food'],
  ['🌮', 'Taco', 'taco mexican tuesday food'],
  ['🌯', 'Burrito', 'burrito wrap lunch'],
  ['🍣', 'Sushi', 'sushi japanese lunch dinner'],
  ['🍜', 'Steaming Bowl', 'ramen noodles soup'],
  ['🍝', 'Spaghetti', 'pasta italian dinner'],
  ['🥪', 'Sandwich', 'sandwich lunch'],
  ['🥐', 'Croissant', 'breakfast pastry bakery'],
  ['🥞', 'Pancakes', 'breakfast brunch'],
  ['🍪', 'Cookie', 'cookie dessert snack'],
  ['🎂', 'Birthday Cake', 'cake birthday celebrate'],
  ['🧁', 'Cupcake', 'cupcake dessert sweet'],
  ['🍫', 'Chocolate Bar', 'chocolate sweet candy'],
  ['🍦', 'Soft Ice Cream', 'ice cream dessert summer'],
  ['🍩', 'Doughnut', 'donut doughnut breakfast sweet'],
  ['🍿', 'Popcorn', 'popcorn movie snack'],
  ['🍽️', 'Fork and Knife with Plate', 'dinner lunch meal restaurant']
]

const ACTIVITIES_RAW: readonly RawEmojiTuple[] = [
  ['🎉', 'Party Popper', 'party celebrate congrats confetti hooray launch'],
  ['🎊', 'Confetti Ball', 'confetti celebrate party'],
  ['🎈', 'Balloon', 'balloon birthday party'],
  ['🎁', 'Wrapped Gift', 'gift present birthday'],
  ['\u2728', 'Sparkles', 'sparkle magic shiny new clean ai'],
  ['🎆', 'Fireworks', 'fireworks celebrate new year'],
  ['🏆', 'Trophy', 'trophy win award champion first'],
  ['🥇', '1st Place Medal', 'gold first winner medal'],
  ['🥈', '2nd Place Medal', 'silver second medal'],
  ['🥉', '3rd Place Medal', 'bronze third medal'],
  ['🏅', 'Sports Medal', 'medal award achievement'],
  ['🎯', 'Bullseye', 'target goal focus hit bullseye'],
  ['⚽', 'Soccer Ball', 'soccer football sport'],
  ['🏀', 'Basketball', 'basketball sport hoops'],
  ['🏈', 'American Football', 'football sport'],
  ['⚾', 'Baseball', 'baseball sport'],
  ['🎾', 'Tennis', 'tennis sport'],
  ['⛳', 'Flag in Hole', 'golf sport'],
  ['🎳', 'Bowling', 'bowling game'],
  ['🎮', 'Video Game', 'gaming controller play game'],
  ['🎲', 'Game Die', 'dice random game'],
  ['🧩', 'Puzzle Piece', 'puzzle solve fit piece'],
  ['🎵', 'Musical Note', 'music song tune'],
  ['🎶', 'Musical Notes', 'music songs melody'],
  ['🎧', 'Headphone', 'headphones music audio focus'],
  ['🎤', 'Microphone', 'mic podcast speak sing'],
  ['🎸', 'Guitar', 'guitar music rock'],
  ['🎨', 'Artist Palette', 'art design paint creative'],
  ['🎬', 'Clapper Board', 'movie video film action'],
  ['🎟️', 'Admission Tickets', 'ticket event concert'],
  ['🎓', 'Graduation Cap', 'graduation learn school degree']
]

const TRAVEL_RAW: readonly RawEmojiTuple[] = [
  ['🚀', 'Rocket', 'rocket launch ship fast startup space'],
  ['✈️', 'Airplane', 'flight plane travel trip airport'],
  ['🛫', 'Airplane Departure', 'depart takeoff flight travel'],
  ['🛬', 'Airplane Arrival', 'arrive land flight travel'],
  ['🚗', 'Automobile', 'car drive commute road'],
  ['🚕', 'Taxi', 'taxi cab ride'],
  ['🚌', 'Bus', 'bus transit commute'],
  ['🚆', 'Train', 'train rail commute'],
  ['🚲', 'Bicycle', 'bike cycling ride'],
  ['⛵', 'Sailboat', 'sail boat ocean'],
  ['🚢', 'Ship', 'ship cruise boat'],
  ['⚓', 'Anchor', 'anchor marine stable'],
  ['🚧', 'Construction', 'wip work in progress roadblock'],
  ['🚦', 'Vertical Traffic Light', 'traffic signal status'],
  ['🏠', 'House', 'home house wfh remote'],
  ['🏢', 'Office Building', 'office work building headquarters'],
  ['🏥', 'Hospital', 'hospital medical health'],
  ['🏨', 'Hotel', 'hotel stay travel'],
  ['⛺', 'Tent', 'camp outdoors nature'],
  ['🏖️', 'Beach with Umbrella', 'beach vacation holiday pto'],
  ['⛰️', 'Mountain', 'mountain hike nature'],
  ['🏝️', 'Desert Island', 'island vacation getaway'],
  ['🏙️', 'Cityscape', 'city downtown skyline'],
  ['🌅', 'Sunrise', 'morning sunrise dawn'],
  ['🌇', 'Sunset', 'evening sunset dusk'],
  ['🧭', 'Compass', 'compass direction navigate'],
  ['🗺️', 'World Map', 'map travel plan'],
  ['📍', 'Round Pushpin', 'location pin map place'],
  ['🧳', 'Luggage', 'luggage suitcase travel trip']
]

const OBJECTS_RAW: readonly RawEmojiTuple[] = [
  ['💡', 'Light Bulb', 'idea tip bright insight smart'],
  ['💻', 'Laptop', 'laptop computer work code remote'],
  ['🖥️', 'Desktop Computer', 'desktop monitor pc screen'],
  ['⌨️', 'Keyboard', 'keyboard type computer'],
  ['📱', 'Mobile Phone', 'phone mobile smartphone call'],
  ['☎️', 'Telephone', 'phone call contact'],
  ['✉️', 'Envelope', 'email mail message letter'],
  ['📧', 'E-Mail', 'email mail inbox'],
  ['📥', 'Inbox Tray', 'inbox receive mail'],
  ['📤', 'Outbox Tray', 'outbox send mail'],
  ['📦', 'Package', 'package box ship delivery release'],
  ['📅', 'Calendar', 'calendar date schedule meeting'],
  ['📆', 'Tear-Off Calendar', 'calendar date day'],
  ['📝', 'Memo', 'note memo draft write edit'],
  ['📋', 'Clipboard', 'clipboard list checklist copy'],
  ['📌', 'Pushpin', 'pin important reminder'],
  ['📎', 'Paperclip', 'attach attachment paperclip file'],
  ['📁', 'File Folder', 'folder directory files'],
  ['📂', 'Open File Folder', 'folder open files'],
  ['📄', 'Page Facing Up', 'document file report pdf'],
  ['📈', 'Chart Increasing', 'chart growth up metrics revenue'],
  ['📉', 'Chart Decreasing', 'chart down metrics'],
  ['📊', 'Bar Chart', 'chart analytics data stats'],
  ['🔍', 'Magnifying Glass Tilted Left', 'search find lookup zoom'],
  ['🔒', 'Locked', 'lock secure private security'],
  ['🔓', 'Unlocked', 'unlock open access'],
  ['🔑', 'Key', 'key password access important'],
  ['🛠️', 'Hammer and Wrench', 'tools fix build maintenance'],
  ['⚙️', 'Gear', 'settings config options gear'],
  ['🔗', 'Link', 'link url chain connect'],
  ['🔔', 'Bell', 'bell notify reminder alert'],
  ['⏰', 'Alarm Clock', 'alarm time deadline reminder'],
  ['⏳', 'Hourglass Not Done', 'wait pending loading time'],
  ['📣', 'Megaphone', 'announce news broadcast launch'],
  ['🔖', 'Bookmark', 'bookmark save tag'],
  ['📚', 'Books', 'books docs study reading'],
  ['💰', 'Money Bag', 'money budget finance revenue'],
  ['💳', 'Credit Card', 'card payment billing'],
  ['🧾', 'Receipt', 'receipt invoice expense'],
  ['💼', 'Briefcase', 'work business job meeting'],
  ['👑', 'Crown', 'crown king queen vip top'],
  ['💎', 'Gem Stone', 'gem diamond quality value']
]

const SYMBOLS_RAW: readonly RawEmojiTuple[] = [
  ['❤️', 'Red Heart', 'heart love like thanks care'],
  ['🧡', 'Orange Heart', 'heart orange love'],
  ['💛', 'Yellow Heart', 'heart yellow love friendship'],
  ['💚', 'Green Heart', 'heart green love'],
  ['💙', 'Blue Heart', 'heart blue love trust'],
  ['💜', 'Purple Heart', 'heart purple love'],
  ['🤍', 'White Heart', 'heart white pure'],
  ['🖤', 'Black Heart', 'heart black dark'],
  ['💔', 'Broken Heart', 'heartbreak sad broken'],
  ['💖', 'Sparkling Heart', 'heart sparkle love'],
  ['💕', 'Two Hearts', 'hearts love'],
  ['💯', 'Hundred Points', '100 perfect agree exact'],
  ['✅', 'Check Mark Button', 'check done yes complete approved'],
  ['✔️', 'Check Mark', 'check yes ok'],
  ['☑️', 'Check Box with Check', 'checkbox done task'],
  ['❌', 'Cross Mark', 'no cancel wrong delete x'],
  ['❗', 'Red Exclamation Mark', 'important alert urgent exclamation'],
  ['❓', 'Red Question Mark', 'question help ask'],
  ['‼️', 'Double Exclamation Mark', 'urgent bang alert'],
  ['⚠️', 'Warning', 'warning caution alert attention'],
  ['🚫', 'Prohibited', 'no stop blocked forbidden'],
  ['➕', 'Plus', 'add plus more'],
  ['➖', 'Minus', 'minus remove less'],
  ['♻️', 'Recycling Symbol', 'recycle green reuse'],
  ['➡️', 'Right Arrow', 'arrow right next'],
  ['⬅️', 'Left Arrow', 'arrow left back'],
  ['⬆️', 'Up Arrow', 'arrow up increase'],
  ['⬇️', 'Down Arrow', 'arrow down decrease'],
  ['🔄', 'Counterclockwise Arrows Button', 'refresh sync reload repeat'],
  ['♾️', 'Infinity', 'infinity forever loop'],
  ['💬', 'Speech Balloon', 'chat comment message talk'],
  ['💭', 'Thought Balloon', 'thought idea dream'],
  ['💤', 'ZZZ', 'sleep tired snooze'],
  ['💥', 'Collision', 'boom impact bang'],
  ['💫', 'Dizzy', 'star sparkle swirl'],
  ['🆕', 'NEW Button', 'new fresh launch'],
  ['ℹ️', 'Information', 'info help details'],
  ['🟢', 'Green Circle', 'green status online go'],
  ['🟡', 'Yellow Circle', 'yellow status pending caution'],
  ['🔴', 'Red Circle', 'red status live stop urgent'],
  ['🔵', 'Blue Circle', 'blue status dot']
]

export const EMOJI_CATALOG: readonly EmojiEntry[] = [
  ...buildEntries('smileys', SMILEYS_RAW),
  ...buildEntries('gestures', GESTURES_RAW),
  ...buildEntries('nature', NATURE_RAW),
  ...buildEntries('food', FOOD_RAW),
  ...buildEntries('activities', ACTIVITIES_RAW),
  ...buildEntries('travel', TRAVEL_RAW),
  ...buildEntries('objects', OBJECTS_RAW),
  ...buildEntries('symbols', SYMBOLS_RAW)
]

const EMOJI_BY_CHAR = new Map<string, EmojiEntry>(EMOJI_CATALOG.map((entry) => [entry.emoji, entry]))

export function getEmojiEntry(emoji: string): EmojiEntry | undefined {
  return EMOJI_BY_CHAR.get(emoji)
}

export function getEmojisByCategory(category: EmojiCategoryId): EmojiEntry[] {
  return EMOJI_CATALOG.filter((entry) => entry.category === category)
}

/**
 * Filters the emoji catalog by name, keywords, category label, or literal emoji.
 * Multi-word queries require every term to match; prefix and exact matches rank first.
 */
export function searchEmojis(query: string): EmojiEntry[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...EMOJI_CATALOG]

  const terms = normalized.split(/\s+/).filter(Boolean)
  const categoryLabels = new Map(EMOJI_CATEGORIES.map((c) => [c.id, c.label.toLowerCase()]))

  const scored: { entry: EmojiEntry; score: number }[] = []

  for (const entry of EMOJI_CATALOG) {
    const nameLower = entry.name.toLowerCase()
    const catLower = categoryLabels.get(entry.category) || ''
    let totalScore = 0
    let allMatched = true

    for (const term of terms) {
      if (entry.emoji === term) {
        totalScore += 100
        continue
      }
      const exactKwIdx = entry.keywords.indexOf(term)
      if (exactKwIdx !== -1) {
        totalScore += exactKwIdx === 0 ? 55 : 40
        if (nameLower === term || nameLower.startsWith(`${term} `) || nameLower.endsWith(` ${term}`) || nameLower.includes(` ${term} `)) {
          totalScore += 10
        }
        continue
      }
      if (nameLower === term) {
        totalScore += 50
        continue
      }
      if (entry.keywords.some((kw) => kw.startsWith(term))) {
        totalScore += 25
        continue
      }
      if (nameLower.startsWith(term) || nameLower.includes(` ${term}`)) {
        totalScore += 20
        continue
      }
      if (entry.keywords.some((kw) => kw.includes(term))) {
        totalScore += 10
        continue
      }
      if (nameLower.includes(term) || catLower.includes(term)) {
        totalScore += 5
        continue
      }
      allMatched = false
      break
    }

    if (allMatched) {
      scored.push({ entry, score: totalScore })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.map((item) => item.entry)
}

export function loadRecentEmojis(storage: Pick<Storage, 'getItem'> | null = getSafeLocalStorage()): string[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(RECENT_EMOJIS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item)) {
        seen.add(item)
        result.push(item)
        if (result.length >= MAX_RECENT_EMOJIS) break
      }
    }
    return result
  } catch {
    return []
  }
}

export function recordRecentEmoji(
  emoji: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = getSafeLocalStorage()
): string[] {
  if (!emoji) return loadRecentEmojis(storage)
  const existing = loadRecentEmojis(storage)
  const next = [emoji, ...existing.filter((item) => item !== emoji)].slice(0, MAX_RECENT_EMOJIS)
  if (storage) {
    try {
      storage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // ignore storage quota or access errors
    }
  }
  return next
}

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}
