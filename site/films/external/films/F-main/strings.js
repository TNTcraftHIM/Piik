// F-main · every word in the film, keyed by language. Interface labels are the product's own words
// (src/client/locales/zh.ts and en.ts). The said lines are big and playful, the small lines under them plain
// (大字俏皮，小字正经), in the friends' living-room voice the product itself uses. Each language is written for its own
// audience: the English lines are a script of their own, not a translation. Keys under say, small, bubble, stamp and
// label are what the film SAYS; everything under ui, names, win and pic is a label inside a demonstration.

// Words the film shows in two places, written once: the product's eyebrow (the launcher's, the website's and the
// end card's) and the two functions whose small line wears the poster's own label.
const ZH = { eyebrow: '属于你的线上客厅', watchTogether: '同步观看', play: '多人同乐' };
const EN = { eyebrow: 'Your own online living room', watchTogether: 'Watch together', play: 'Co-play' };

export const STRINGS = {
  zh: {
    say: {
      // (a question its third row turns: 但… lands with the first problem on the right)
      hook: '好东西，\n想给朋友看？\n但…',
      // (the savior of the day announced: its second row with Piika out of the icon)
      intro: '认识一下，\nPiik。',
      dbl: '轻轻一点，\n客厅开张！',
      link: '发个链接，\n点开就来！',
      devices: '电脑、手机、平板，\n统统上沙发！',
      // (the hook's payoff; the button under it already says 开始分享)
      share: '点一下，\n朋友一起围观！',
      delay: '超低延迟，\n像坐在一起看。',
      anyone: '谁都能分享，\n想看谁看谁。',
      phone: '掏出手机，\n也能秀一把！',
      // (a voice channel, not a call: drop in when you feel like talking)
      voice: '想聊就进来，\n不用打电话。',
      chat: '边看边吐槽，\n截图随手发！',
      sync: '一起看视频，\n你停大家停。',
      help: '卡关了？\n朋友帮你过。',
      party: '一台电脑，\n全员挤进来玩！',
      light: '小窗挂着，\n边玩边聊。',
      allInOne: '一个 Piik，\n全都有。',
      climax: '这才叫\n一起玩！',
      last: '沙发已备好，\n叫朋友来吧！',
      brand: '来，看点\n好康的。',
    },
    // Under a said line that stands for a function, a small line names it or settles the doubt the line leaves, true
    // as it stands, with no condition and no platform. The hook, the introduction, the two quick labels, the small
    // window, the poster's sum, the climax and the last call carry none.
    small: {
      free: '免费，开箱即用',
      // (the product's own words, README and the website: 免注册、免安装; they answer the opening's first two problems)
      noInstall: '免注册，免安装',
      devices: '甩个链接，打开就看',
      share: '屏幕、窗口任选',
      delay: '快乐实时到达',
      // (README: 同一房间里可多人同时分享)
      anyone: '多人同时分享',
      // (any phone shares: its camera in a browser, its screen with the App; the line names neither)
      phone: '手机也能开播',
      voice: '连麦语音，点击就行',
      chat: '聊天、文件、图片，都行',
      sync: ZH.watchTogether,
      help: '远程控制',
      party: ZH.play,
      // (what it is; it stays on the end card to the last still)
      eyebrow: ZH.eyebrow,
      site: 'piik.tv',
      // (the end card, beside the address)
      license: '免费开源 · MIT 协议',
    },
    bubble: { look: '快看！', watching: '看着呢！' },
    // the opening's five problems, in the order they happen: the words of their things (fuss.js: the form's heading,
    // the install bar's caption, the pay gate's sign, the phone's screen, the late picture's state), three plain
    // characters each. The style films F-a and F-px still stamp them.
    stamp: { signup: '要注册', install: '要安装', pay: '要付费', platform: '挑设备', lag: '延迟高' },
    // the poster's parts, and the two labels of the danmaku and tomato beats. (The poster's sixth part, watching a video
    // together, wears the product's own word, ui.watchTogether.) 多人同乐 is playing together on one computer.
    label: { chat: '聊天', voice: '语音', screen: '屏幕共享', files: '传文件', play: ZH.play, danmaku: '刷弹幕', tomato: '丢番茄' },
    names: { tuan: '阿团', yuan: '小圆', dian: '阿点', cong: '大聪明' },
    app: 'Piik',
    // the product's own words (zh.ts)
    ui: {
      // (copyLink is the invitation's own button: a new room is private, so it copies an invitation without a password)
      lounge: '客厅', rooms: '房间', startShare: '开始分享', copyLink: '复制免密邀请', copied: '已复制',
      pickerTitle: '选择分享来源', tabBrowser: '浏览器', tabCamera: '摄像头', tabWindow: '程序 / 窗口', tabDisplay: '屏幕',
      appSound: '分享此应用的声音', grid: '平铺', focus: '聚焦', placeholder: '说点什么…', privateNote: '私密房间，凭邀请进入。',
      voice: '语音控制', inviteTitle: '邀请朋友',
      launchEyebrow: ZH.eyebrow, launchFirst: '来，看点', launchLast: '好康的。', launchDesc: '开个房间，叫朋友来一起看。',
      launchRoom: '在这台设备上启动 Piik', launchStart: '启动', createFirst: '创建第一间房间',
      launchHint: '启动后开个房间，把链接发给朋友，他们用浏览器就能进。', launchChange: '修改设置',
      myChannels: '我的频道', manage: '管理', noChannels: '暂无频道。', addChannel: '收藏频道', defaultProfile: '默认个人资料',
      openTitle: '打开频道或邀请', openField: '频道或邀请地址', open: '打开',
      overview: '房间总览', startRoom: '从一间房间开始', firstHint: '先创建房间，再把邀请发给朋友。聊天、语音和分享都在房间里。',
      noRooms: '暂无可进入的房间',
      watch: '观看', joinVoice: '加入语音', download: '下载',
      watchUrl: '视频或网页地址', startWatch: '开始同步观看', watchTogether: ZH.watchTogether, pauseAll: '为所有人暂停',
      controlling: '正在控制', showOverlay: '显示弹幕', tomato: '丢番茄', party: '撒花', laugh: '笑出声',
      popOut: '弹出房间小窗',
    },
    // the shares' titles (the picker's windows and the tiles): plain words, no real title
    win: { game: '小游戏', draw: '画板', phoneGame: '叠叠塔', camera: '摄像头', video: '猫猫追毛线' },
    // words inside the pictures and the chat
    pic: {
      msg: '刚才太险了！', file: '炮弹集锦.zip', fileSize: '2.4 MB', shot: '截图.png',
      bullets: ['好帅！', '再来！', '哈哈哈哈'],
    },
  },
  en: {
    say: {
      // (the third row lands with the first problem, and the end card's "Share the good stuff." answers it; three
      // periods, because the said lines' font draws … centred on the line, as Chinese sets it)
      hook: 'Got good stuff\nto share?\nBut...',
      intro: 'Meet\nPiik.',
      // (a shop's sign: the living room opens as the launcher springs out)
      dbl: 'Living room,\nnow open!',
      link: 'Send a link,\nfriends drop in!',
      // (the first row a word a friend: each device as its friend lands on the couch)
      devices: 'Laptop, phone, tablet,\nall on the couch!',
      share: 'Hit share,\nall eyes on you!',
      delay: 'Ultra-low latency,\nright next to you.',
      // (both rows end clear of the camera tile being picked, as the next line's rows end clear of the raised phone)
      anyone: 'We all share,\nyou pick!',
      phone: 'On a phone?\nShare away!',
      // (a voice channel, not a call: drop in when you feel like talking)
      voice: 'Feel like talking?\nJust hop in.',
      chat: 'Roast as you watch,\ndrop screenshots!',
      sync: 'Watch a video,\npause in sync!',
      help: 'Stuck on a level?\nPass the controls!',
      party: 'One screen,\neverybody plays!',
      light: 'Pop it out,\nplay and chat.',
      allInOne: 'Just Piik—\nit’s all here.',
      climax: 'Now that’s\nplaying together!',
      last: 'The couch is ready.\nBring your friends!',
      brand: 'Share the\ngood stuff.',
    },
    small: {
      free: 'Free, ready to go',
      // (the website's words)
      noInstall: 'No accounts, no installs',
      devices: 'Open the link and watch',
      share: 'Any screen or window',
      delay: 'Fun, in real time',
      // (as short as the Chinese: a longer line covers the share NotABot picks, on its laptop below)
      anyone: 'All at once',
      phone: 'Phones go live too',
      voice: 'Room voice, just join',
      chat: 'Chat, files and pictures',
      sync: EN.watchTogether,
      help: 'Remote control',
      party: EN.play,
      eyebrow: EN.eyebrow,
      site: 'piik.tv',
      license: 'Free & open source · MIT',
    },
    // (his Look! comes back at the stop, and this time the couch answers: they are already watching)
    bubble: { look: 'Look!', watching: 'We’re watching!' },
    // the words of the five things in the order they happen: the form's heading, the install bar's caption, the pay
    // gate's sign, the phone's screen, the late picture's state
    stamp: { signup: 'Sign up', install: 'Install', pay: 'Pay up', platform: 'PC only', lag: 'Lagging...' },
    label: { chat: 'Chat', voice: 'Voice', screen: 'Screen sharing', files: 'Files', play: EN.play, danmaku: 'On-screen chat', tomato: 'Toss tomatoes' },
    names: { tuan: 'ThisIsFine', yuan: 'Leeroy', dian: 'NotABot', cong: 'Big Brain' },
    app: 'Piik',
    // the product's own words (en.ts)
    ui: {
      lounge: 'Living room', rooms: 'Rooms', startShare: 'Start sharing', copyLink: 'Copy password-free invitation', copied: 'Copied',
      pickerTitle: 'Choose what to share', tabBrowser: 'Browser', tabCamera: 'Camera', tabWindow: 'Apps / Windows', tabDisplay: 'Screens',
      appSound: 'Share this application’s sound', grid: 'Grid', focus: 'Focus', placeholder: 'Say something…', privateNote: 'Private room. Enter with an invitation.',
      voice: 'Voice controls', inviteTitle: 'Invite friends',
      launchEyebrow: EN.eyebrow, launchFirst: 'Share the', launchLast: 'good stuff.', launchDesc: 'Open a room to talk, chat and share your screen.',
      launchRoom: 'Start Piik on this device', launchStart: 'Start', createFirst: 'Create your first room',
      launchHint: 'Start, open a room and send friends the link. They join in a browser.', launchChange: 'Change settings',
      myChannels: 'My channels', manage: 'Manage', noChannels: 'No channels yet.', addChannel: 'Save a channel', defaultProfile: 'Default profile',
      openTitle: 'Open a channel or invitation', openField: 'Channel or invite link', open: 'Open',
      overview: 'Rooms', startRoom: 'Make room for friends', firstHint: 'Create a room, then invite your friends. Chat, voice and screen sharing happen there.',
      noRooms: 'No rooms available yet',
      watch: 'Watch', joinVoice: 'Join voice', download: 'Download',
      watchUrl: 'Video or webpage URL', startWatch: 'Start watching together', watchTogether: EN.watchTogether, pauseAll: 'Pause for everyone',
      controlling: 'Controlling', showOverlay: 'Show chat on screen', tomato: 'Toss tomato', party: 'Celebrate', laugh: 'Laugh',
      popOut: 'Pop out room',
    },
    win: { game: 'Mini game', draw: 'Sketchpad', phoneGame: 'Stack Tower', camera: 'Camera', video: 'Cat vs. Yarn' },
    pic: {
      msg: 'That was close!', file: 'highlights.zip', fileSize: '2.4 MB', shot: 'screenshot.png',
      bullets: ['So cool!', 'Again!', 'HAHAHA'],
    },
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
