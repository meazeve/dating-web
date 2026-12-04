const introCopy = '26岁，在上海做品牌设计。喜欢散步、展览和周末探店。希望认识一个愿意沟通、认真对待感情的人。';
const expectCopy = '希望你27–33岁，长期在上海生活。愿意沟通，有稳定的生活节奏，想认真谈一段感情。';
function matchPersonCard({name,age,photo,meta},content=''){return `<article class="recommend-card recommend-refined">
  <div class="recommend-hero">
    <img class="recommend-photo" src="assets/${photo}.png" alt="${name}的示例照片">
    <div class="recommend-identity">
      <div class="person-line"><h1 class="person-name">${name}</h1><span class="person-age">${age}岁</span>${D.icon('male',17)}</div>
      <p class="person-meta">${meta}</p>
    </div>
  </div>
  <div class="recommend-body">
    ${content}
  </div></article>`;}
function recommendation(saved=false){return `${matchPersonCard({name:'亦辰',age:28,photo:'yichen',meta:'上海 · 产品经理'},`<section class="recommend-reasons">
      <h2 class="reason-heading">${D.icon('heart',17)}为什么值得见</h2>
      <ul class="reasons">
        <li><span class="reason-mark">${D.icon('check',12)}</span><span class="reason-copy">都在上海生活，希望认真发展感情。</span></li>
        <li><span class="reason-mark">${D.icon('check',12)}</span><span class="reason-copy">都喜欢散步、咖啡，周末容易安排在一起。</span></li>
        <li><span class="reason-mark">${D.icon('check',12)}</span><span class="reason-copy">你重视沟通，他也愿意耐心听对方的想法。</span></li>
      </ul>
    </section>
    <aside class="attention"><div class="attention-title">${D.icon('message',15)}<strong>需要注意</strong></div><p>他工作日较忙，可以先聊聊彼此能安排的时间。</p></aside>
    ${saved?`<div class="saved-decision"><strong>你已选择愿意见面</strong>等待对方回应</div>${D.button('查看见面进展','waiting','outline')}`:`<div class="action-pair recommend-actions">${D.button('暂时不见','home','outline')}${D.button(`${D.icon('heart',17)}<span>愿意见面</span>`,'waiting')}</div>`}
    `)}${saved?`<div style="margin-top:15px">${D.link('查看分身对话','dialogue')}</div>`:''}`;}
window.SCREENS.push(
  {id:'login',group:'onboarding',title:'微信登录',route:'pages/entry/index',nav:'',back:false,tab:null,html:()=>`<section class="login-screen"><img class="login-art" src="assets/login-portraits.webp" alt=""><div class="login-wordmark">Match</div><h1 class="login-slogan">用更少的时间，<br>遇见合适的人</h1><div class="login-bottom"><button class="btn btn-primary" data-login><span class="wechat-icon" aria-hidden="true">&#xE691;</span>微信登录</button><label class="consent"><input type="checkbox" aria-label="同意用户协议和隐私政策"><span>已阅读并同意 <a href="#policy" data-go="policy">《用户协议》</a>和<a href="#policy" data-go="policy">《隐私政策》</a></span></label></div></section>`},
  {id:'gender',group:'onboarding',title:'首次确认性别',route:'pages/profile-input/index?step=gender',nav:'认识你',back:true,tab:null,html:()=>`<section class="onboard-page">${D.head('我是','确认后无法修改')}<div class="gender-options" data-choice-group><button class="gender-option" data-choice="gender" aria-pressed="false">${D.icon('male',54)}<span>男生</span></button><button class="gender-option selected" data-choice="gender" aria-pressed="true">${D.icon('female',54)}<span>女生</span></button></div><div style="margin-top:50px">${D.button('确认并继续','profile-input')}</div></section>`},
  {id:'profile-input',group:'onboarding',title:'填写资料',route:'pages/profile-input/index',nav:'我的资料',back:true,tab:null,html:()=>`<section style="padding-top:13px"><div class="form-section"><h1 class="section-title">我想认识的人</h1><textarea class="textarea profile-text" maxlength="2000" aria-label="我想认识的人">${expectCopy}</textarea><p class="field-count">${expectCopy.length}/2000</p></div><div class="form-section"><h2 class="section-title">关于我</h2><textarea class="textarea profile-text" maxlength="2000" aria-label="关于我">${introCopy}</textarea><p class="field-count">${introCopy.length}/2000</p></div><div class="profile-footer">${D.button('下一步','photos')}</div></section>`},
  {id:'photos',group:'onboarding',title:'上传照片',route:'pages/photos/index',nav:'我的照片',back:true,tab:null,html:()=>`${D.head('让相遇更真实','上传1–3张清晰的本人照片')}<div class="photo-strip"><div class="photo-tile"><img src="assets/zhixia.png" alt="知夏的示例照片"><button class="photo-close" aria-label="删除照片" data-remove-photo>${D.icon('close',13)}</button><span class="photo-caption">首图</span></div><button class="photo-tile" data-add-photo aria-label="添加照片">${D.icon('plus',24)}</button><button class="photo-tile" data-add-photo aria-label="添加照片">${D.icon('plus',24)}</button></div><p class="muted tiny">匹配后，对方可查看你的照片。</p><div class="photo-ready">${D.icon('check',16)}资料已就绪</div><div style="margin-top:35px">${D.button('保存并返回心动','home')}</div>`},
  {id:'home',group:'matching',title:'心动 · 初始',route:'pages/home/index',nav:'',back:false,tab:'home',html:()=>`
    <section class="home-start home-refined">
      <div class="home-visual" aria-hidden="true">
        <div class="home-glow"></div><div class="home-orbit"></div><div class="home-card-back"></div>
        <div class="home-card-front"><div class="home-card-heart">${D.icon('heart',68)}</div></div>
        <i class="home-scene-dot dot-one"></i><i class="home-scene-dot dot-two"></i>
      </div>
      <h1>用更少的时间，<br><span>遇见合适的人</span></h1>
      <p class="home-caption">从一次认真相遇开始</p>
      <div class="home-action">${D.button('开始匹配'+D.icon('chevron-right',18),'matching')}</div>
    </section>`},
  {id:'matching',group:'matching',title:'匹配中',route:'pages/match-progress/index',nav:'匹配中',back:true,tab:null,html:()=>`
    <section class="matching-page matching-refined">
      <header class="matching-heading"><h1>正在为你寻找<br>值得认识的人</h1></header>
      <div class="matching-scene" aria-hidden="true">
        <div class="matching-halo"></div><div class="matching-orbit"></div>
        <article class="match-profile-card match-card-self">
          <span class="match-card-icon">${D.icon('person',25)}</span><strong>我是谁</strong>
          <span class="match-card-lines"><i></i><i></i><i></i></span>
        </article>
        <article class="match-profile-card match-card-wish">
          <span class="match-card-icon">${D.icon('heart',25)}</span><strong>我想找谁</strong>
          <span class="match-card-lines"><i></i><i></i><i></i></span>
        </article>
        <div class="matching-heart">${D.icon('heart',28)}</div>
      </div>
      <div class="matching-status" role="status"><div class="waiting-dots" aria-hidden="true"><i></i><i></i><i></i></div><p>正在匹配，请稍候</p></div>
      <div class="matching-exit">${D.link('稍后再看','home')}</div>
    </section>`},
  {id:'dialogue',group:'matching',title:'AI分身对话',route:'pages/explanation/index',nav:'了解彼此',back:true,tab:null,html:()=>`<div class="dialogue-screen">
    <div class="dialogue-intro"><h1>先听听彼此的期待</h1></div>
    <div class="dialogue-controls"><div class="dialogue-state"><i></i><span data-dialogue-state>对话结束</span></div><span class="dialogue-controls-line"></span><button class="text-link" data-dialogue-skip hidden>查看全部</button></div>
    <div class="dialogue-chat" role="log" aria-label="AI 分身对话" aria-live="polite" aria-relevant="additions" tabindex="0">
      <div class="chat-message right"><p class="speaker">我的 AI 分身</p><div class="chat-bubble"><p>我周末喜欢去看展，也喜欢找家咖啡馆坐坐。对我来说，有意思的不只是去了哪里，而是看到同一件作品时，两个人会不会注意到不同的东西。</p><p>你提到喜欢咖啡和散步，我有点好奇：一个不赶时间的周末，你通常会想怎么开始？</p></div></div>
      <div class="chat-message"><p class="speaker">对方的 AI 分身</p><div class="chat-bubble"><p>你说两个人会注意到不同的东西，这比把行程安排得很满更吸引我。我喜欢咖啡和散步，也愿意把时间留给一段自然展开的聊天。</p><p>如果先看展、再边走边聊，我可能会想听听你为什么停在某件作品前。你会更喜欢分享感受，还是先安静看一会儿？</p></div></div>
      <div class="chat-message right"><p class="speaker">我的 AI 分身</p><div class="chat-bubble"><p>我大概会先安静看一会儿，再把刚才留意到的小地方讲给你听。不一定要有多专业的见解，哪怕看法不一样，也可以慢慢说。</p><p>你提到把时间留给聊天，我想到自己更在意的其实是沟通的感觉：不急着下判断，也不需要每句话都立刻找到共同点。</p></div></div>
      <div class="chat-message"><p class="speaker">对方的 AI 分身</p><div class="chat-bubble"><p>你说不必每句话都找到共同点，我会比较放松。认真沟通对我也重要，只是我工作日比较忙，有时能留给聊天的时间有限，这可能是需要一起摸索的地方。</p><p>我愿意认真了解彼此，但不想用一句“我会安排好”跳过去。对你来说，忙的时候怎样保持联系，才会觉得被放在心上？</p></div></div>
      <div class="chat-message right"><p class="speaker">我的 AI 分身</p><div class="chat-bubble"><p>你没有直接说“忙也不是问题”，反而让我更愿意把这个话题聊具体。我希望发展的是长期关系，认真对待不一定等于随时在线，但也不希望一直猜对方是不是还想继续了解。</p><p>如果忙时能把自己的状态说清楚，再找到双方都舒服的节奏，我会觉得比勉强增加聊天次数更有意义。</p></div></div>
      <div class="chat-message"><p class="speaker">对方的 AI 分身</p><div class="chat-bubble"><p>你在意的是不用一直猜，我理解这个区别。我也希望认真发展一段关系，愿意为沟通留出时间；不过我们对“联系得够不够”的感觉是否一样，还得在相处中慢慢知道。</p><p>比起现在就约定一个固定频率，我更想听听：当两个人节奏不一致时，你会怎样把自己的感受告诉对方？</p></div></div>
      <div class="chat-message right"><p class="speaker">我的 AI 分身</p><div class="chat-bubble"><p>我会想把具体发生了什么、自己是什么感受分开说，也听听对方当时的处境。这是我希望做到的沟通方式，实际能不能让彼此舒服，还要在相处里看。</p><p>所以咖啡或散步对我挺有吸引力：不用急着给关系下结论，可以先看看聊天时是否自在、分歧出现时能不能把话接下去。</p></div></div>
      <div class="chat-message"><p class="speaker">对方的 AI 分身</p><div class="chat-bubble"><p>你把“希望怎样沟通”和“实际相处怎样”分开，我也愿意保留这个空间。我们都想认真认识一个人，咖啡和散步也是能聊起来的共同话题，但这些还不足以替真实相处作判断。</p><p>如果以后有机会见面，我想从轻松的话题开始，再听听那些文字里还没有展开的部分。是否继续了解，留给见面后的真实感受。</p></div></div>
    </div>
    <div class="dialogue-footer">${D.button('认识真实的对方','recommendation')}</div>
  </div>`},
  {id:'recommendation',group:'matching',title:'心动 · 匹配结果',route:'pages/home/index',nav:'',back:false,tab:'home',html:()=>recommendation(false)},
  {id:'match-detail',group:'matching',title:'已保存的匹配结果',route:'pages/match-detail/index',nav:'匹配结果',back:true,tab:'records',html:()=>`<p class="saved-caption">10月30日 14:20</p>${recommendation(true)}`},
  {id:'waiting',group:'matching',title:'已表达见面意向',route:'pages/decision-result/index',nav:'见面进展',back:true,tab:'home',html:()=>`<section class="wait-card"><div class="wait-portraits">${D.avatar('zhixia')}${D.avatar('yichen')}</div><h1>已表达见面意向</h1><p>等待对方回应</p>${D.button('继续匹配','home')}${D.link('查看匹配结果','match-detail')}</section>`},
  {id:'female-ready',group:'dates',title:'双方愿意见面 · 女方',route:'pages/decision-result/index',nav:'见面进展',back:true,tab:'dates',html:()=>`<section class="wait-card"><div class="status-symbol">${D.icon('check',34)}</div><h1>你们都愿意见面</h1><p>选几个方便的时间和地点吧</p>${D.button('安排约会','date-edit')}${D.link('继续匹配','home')}</section>`},
  {id:'male-waiting',group:'dates',title:'等待女方提供方案',route:'pages/availability/index',nav:'约会安排',back:true,tab:'dates',html:()=>`<section class="wait-card"><div class="wait-portraits">${D.avatar('yichen')}${D.avatar('zhixia')}</div><h1>等待对方安排</h1><p>知夏正在选择时间和地点</p><div class="wait-note">有新安排时，记录页会提醒你。</div>${D.button('继续匹配','home')}${D.link('查看匹配结果','match-detail')}</section>`},
  {id:'dates-empty',group:'dates',title:'约会 · 尚未确定',route:'pages/meetings/index',nav:'',back:false,tab:'dates',html:()=>`<div class="stack dates-empty-page">${D.head('我的约会')}<nav class="list-tabs" aria-label="约会分类"><button class="list-tab active" data-go="dates-empty" aria-current="page">待赴约</button><button class="list-tab" data-go="dates-done">已完成</button><button class="list-tab" data-go="dates-cancelled">已取消</button></nav><section class="dates-empty-state"><div class="dates-empty-art" aria-hidden="true"><div class="dates-empty-orbit"></div><div class="dates-empty-calendar">${D.icon('calendar',42)}</div><span class="dates-empty-heart">${D.icon('heart',16)}</span></div><h2>还没有确定的约会</h2><p>双方确认时间和地点后，<br>约会就会出现在这里。</p><div class="dates-empty-action">${D.button('去心动看看','home','outline')}</div></section></div>`},
  {id:'no-candidate',group:'support',title:'暂无合适推荐',route:'pages/match-progress/index?state=empty',nav:'匹配结果',back:true,tab:null,html:()=>`<div class="empty-panel"><div class="status-symbol">${D.icon('heart',34)}</div><h2>暂时没有合适的推荐</h2><p>稍后再来看看</p>${D.button('返回心动','home')}${D.link('调整资料与期待','profile-input')}</div>`},
  {id:'match-error',group:'support',title:'匹配暂未完成',route:'pages/match-progress/index?state=failed',nav:'匹配进度',back:true,tab:null,html:()=>`<div class="empty-panel"><div class="status-symbol">${D.icon('clock',34)}</div><h2>这次匹配暂未完成</h2><p>你的资料已保留</p>${D.button('返回心动','home')}${D.link('重新查看状态','matching')}</div>`},
  {id:'date-history',group:'dates',title:'约会记录 · 只读',route:'pages/appointment/index?view=record',nav:'约会记录',back:true,tab:'dates',html:()=>`<div class="stack"><div class="date-hero stack-sm"><span class="tag">已完成</span><strong class="appointment-date">10月28日 周三</strong><div class="page-title">14:00</div></div><div class="person-line">${D.avatar('yichen')}<div><strong>亦辰</strong><p class="muted small">与你见面的人</p></div></div><div class="row place">${D.icon('location',21)}<p>静安区南京西路1266号，<br>1楼公共咖啡馆</p></div></div>`},
  {id:'date-today',group:'dates',title:'当天 · 确认参加',route:'pages/appointment/index',nav:'约会详情',back:true,tab:'dates',html:()=>`<div class="stack"><div class="date-hero stack-sm"><span class="tag">今天有约会</span><strong class="appointment-date">10月30日 周五</strong><div class="page-title">19:30</div></div><div class="person-line">${D.avatar('yichen')}<div><strong>亦辰</strong><p class="muted small">与你见面的人</p></div></div><div class="row place">${D.icon('location',21)}<p>静安区南京西路1266号，<br>1楼公共咖啡馆</p></div><div style="margin-top:12px">${D.button('确认参加','date-attending')}</div>${D.button('取消约会','dates-cancelled','outline')}</div>`},
  {id:'date-attending',group:'dates',title:'当天 · 已确认参加',route:'pages/appointment/index',nav:'约会详情',back:true,tab:'dates',html:()=>`<div class="stack"><div class="date-hero stack-sm"><span class="tag">已确认参加</span><strong class="appointment-date">10月30日 周五</strong><div class="page-title">19:30</div></div><div class="person-line">${D.avatar('yichen')}<div><strong>亦辰</strong><p class="muted small">与你见面的人</p></div></div><div class="row place">${D.icon('location',21)}<p>静安区南京西路1266号，<br>1楼公共咖啡馆</p></div>${D.button('返回约会','dates','outline')}</div>`},
  {id:'declined-detail',group:'records',title:'已结束的匹配',route:'pages/match-detail/index',nav:'匹配结果',back:true,tab:'records',html:()=>`<p class="saved-caption">10月29日 18:40</p>${matchPersonCard({name:'知远',age:29,photo:'zhiyuan',meta:'上海 · 建筑设计'},'<div class="saved-decision"><strong>你选择了暂时不见</strong>本次匹配已结束</div>')}`}
);
