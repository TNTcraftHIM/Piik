// F-main · every word in the film, keyed by language. Interface labels are the product's own words
// (src/client/locales/zh.ts and en.ts). The said lines are big and playful, the small lines under them plain
// (大字俏皮，小字正经), in the friends' living-room voice the product itself uses: a small line names the function
// in the product's words, never the mechanism.
// Keys under say, small and bubble are what the film SAYS; everything under ui, names,
// win, game and pic is a label inside a demonstration. The opening says nothing but 快看！.

// Words the film shows in two places, written once: the product's eyebrow (the website's and the last page's) and
// the word for watching together (the product's own, ui.watchTogether: the together card's small line and its chip).
const ZH = { eyebrow: '属于你的线上客厅', watchTogether: '同步观看' };
const EN = { eyebrow: 'Your own online living room', watchTogether: 'Watch together' };

export const STRINGS = {
  zh: {
    say: {
      // (big on the burst: his click on 开始分享 opens the room to his friends, Piika springs out; on the beat after it
      // the round stamp beside it)
      intro: '交给 Piik！',
      free: '免费',
      link: '发个链接，\n点开就来！',
      devices: '电脑、手机、平板，\n统统上沙发！',
      // (no superlative)
      delay: '低延迟，\n像坐在一起看。',
      // (after the live fifth, over its eruption and the danmaku that answers it)
      jeer: '边看边起哄！',
      // (小圆 shares her phone's camera at the pier)
      phone: '掏出手机，\n也能秀一把！',
      // the four feature cards, one row each, at the left of the card's window
      multi: '全员同屏！',
      remote: '打不过？我来！',
      together: '一起追剧！',
      voice: '开黑随时聊！',
      // (the list row: every function round the room page; then the price tag on the page's corner)
      allInOne: '一个 Piik，\n全都有。',
      price: '¥0',
      last: '沙发已备好，\n叫朋友来吧！',
      brand: '来，看点\n好康的。',
    },
    // Under a said line that stands for a function, a small line names it or settles the doubt the line leaves, true
    // as it stands, with no condition and no platform. The last call carries none.
    small: {
      // (the product's own words, README and the website: 免注册、免安装)
      noInstall: '免注册，免安装',
      devices: '浏览器就能看',
      // (what a viewer feels)
      delay: '快乐实时到达',
      // (弹幕 is the product's word: 显示弹幕)
      jeer: '弹幕飘过画面',
      phone: '手机也能开播',
      multi: '多人同时分享',
      remote: '远程控制',
      together: ZH.watchTogether,
      voice: '房间语音，随时加入',
      // (the list row's ten chips round the room page, one a sixteenth, in the product's words; the first three are
      // the pillars and stand bigger)
      features: ['屏幕共享', '房间语音', '聊天', '低延迟分享', '多人同时分享', '手机开播', ZH.watchTogether, '远程控制', '弹幕', '传文件'],
      // (what it is; it stays on the last page to the last still)
      eyebrow: ZH.eyebrow,
      site: 'piik.tv',
      // (the last page's two usage rows, apart: friends watch in a browser; the App is installed, on four systems:
      // one row each, so neither reads as the other's promise)
      uses: ['朋友用浏览器就能看，免注册、免安装', 'Piik App 支持 Windows · macOS · Linux · Android'],
      // (the last page's fine print)
      fine: '免费开源 · MIT 协议 · 可自托管',
    },
    // (his shout to his friends, pointing at his screen; 大聪明's sulk after her remote K.O.)
    bubble: { look: '快看！', sulk: '没你帮忙我也能赢！' },
    names: { tuan: '阿团', yuan: '小圆', dian: '阿点', cong: '大聪明' },
    app: 'Piik',
    // the product's own words (zh.ts), as its Minimal room page shows them: the title bar's invite.room.short; the empty
    // TV's greeting (zhPlayful.welcome, one for the room) and host.start; the dock's personal.settings.short (as the
    // screenshots show it), host.device.microphone, voice.listening.short, voice.leave.short; 邀请朋友's invite.room.heading, invite.room.link, common.copy and
    // common.copied, invite.room.more, invite.room.options; the phone's source sheet's tabs (host.sourcePicker.tab.*)
    ui: {
      lounge: '客厅', invite: '邀请', greeting: '有些名场面，得有人见证。', startShare: '开始分享', mic: '麦克风', listen: '收听',
      leave: '退出', settings: '设置', inviteTitle: '邀请朋友', inviteLink: '邀请链接', copy: '复制', copied: '已复制', inviteMore: '更多邀请方式',
      inviteOptions: '邀请选项', tabBrowser: '浏览器', tabCamera: '摄像头', shares: n => `${n} 个分享`, people: '成员',
    },
    // the shares' titles (the tiles and the picker S-kit's room page builds): plain words, no real title (a camera's
    // share is titled with the camera's name, ui.tabCamera)
    win: { draw: '画板', shooter: '射击', fight: '格斗', video: '猫猫追毛线' },
    // the games' own words: the fight's K.O., the computer's name on its bar (大聪明's is names.cong) and the ring of a
    // helmet hit (besides these, numbers; the shooter's kill emblem has none)
    game: { ko: 'K.O.', ping: 'PING', cpu: 'BOSS' },
    // the danmaku over the shares (再来一个！ and 前方高能！ before the live fifth; 去码头整点薯条！ over her pier) and the
    // paper plane's number
    pic: { bullets: ['牛！', '爆头！', '再来一个！', '前方高能！', '去码头整点薯条！'], plane: 'No.9527' },
  },
  en: {
    say: {
      intro: 'Leave it to Piik!',
      free: 'Free',
      link: 'Send a link,\nfriends drop in!',
      // (the first row a word a friend: each device as its friend lands on the couch)
      devices: 'Laptop, phone, tablet,\nall on the couch!',
      delay: 'Low latency,\nright next to you.',
      jeer: 'Heckle as you watch!',
      phone: 'On a phone?\nShare away!',
      multi: 'Everyone on screen!',
      remote: 'Can’t win? My turn!',
      together: 'Binge it together!',
      voice: 'Talk while you play!',
      allInOne: 'Just Piik—\nit’s all here.',
      price: '$0',
      last: 'The couch is ready.\nBring your friends!',
      brand: 'Share the\ngood stuff.',
    },
    small: {
      // (the website's words)
      noInstall: 'No accounts, no installs',
      devices: 'A browser is enough',
      delay: 'Fun, in real time',
      jeer: 'Chat floats across',
      phone: 'Phones go live too',
      multi: 'Many shares at once',
      remote: 'Remote control',
      together: EN.watchTogether,
      voice: 'Room voice, drop in any time',
      features: ['Screen sharing', 'Room voice', 'Chat', 'Low-latency sharing', 'Many shares at once', 'Go live on a phone', EN.watchTogether, 'Remote control', 'On-screen chat', 'Files'],
      eyebrow: EN.eyebrow,
      site: 'piik.tv',
      uses: ['Watch in any browser — no accounts, no installs', 'Piik App for Windows · macOS · Linux · Android'],
      fine: 'Free and open source · MIT · Self-hostable',
    },
    bubble: { look: 'Look!', sulk: 'I could win without you!' },
    names: { tuan: 'ThisIsFine', yuan: 'Leeroy', dian: 'NotABot', cong: 'Big Brain' },
    app: 'Piik',
    // the product's own words (en.ts; the greeting enPlayful.welcome's)
    ui: {
      lounge: 'Living room', invite: 'Invite', greeting: 'Every great moment needs a witness.', startShare: 'Start sharing',
      mic: 'Microphone', listen: 'Listen', leave: 'Leave', settings: 'Settings', inviteTitle: 'Invite friends', inviteLink: 'Invite link', copy: 'Copy',
      copied: 'Copied', inviteMore: 'More ways to invite', inviteOptions: 'Invite options', tabBrowser: 'Browser', tabCamera: 'Camera', shares: n => `Shares: ${n}`, people: 'People',
    },
    win: { draw: 'Sketchpad', shooter: 'Shooter', fight: 'Fighting', video: 'Cat vs. Yarn' },
    game: { ko: 'K.O.', ping: 'PING', cpu: 'BOSS' },
    pic: { bullets: ['Wow!', 'Headshot!', 'One more!', 'Here it comes!', 'Fries at the pier!'], plane: 'No.9527' },
  },
};

/** Every character the film can show in a language (for the font subsets). */
export function allText(lang) {
  const out = new Set();
  const walk = v => {
    if (typeof v === 'string') for (const ch of v) out.add(ch);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(STRINGS[lang]);
  for (const ch of '0123456789.:/·…，。：、！？!?-+ ×%') out.add(ch);
  return [...out].join('');
}
