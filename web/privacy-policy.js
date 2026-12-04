(() => {
  // Project-specific policy draft. Operator identity and contact details must
  // be completed before publication; this file does not change API policies.
  window.renderProjectPrivacyPolicy = () => `
    <article class="project-privacy-policy" aria-labelledby="project-privacy-title">
      <header class="project-privacy-policy__header">
        <p class="project-privacy-policy__eyebrow">认真相遇 · 个人信息保护</p>
        <h1 id="project-privacy-title">隐私政策</h1>
        <p class="project-privacy-policy__meta">项目草案 · 整理日期 2026年10月31日</p>
      </header>

      <aside class="project-privacy-policy__draft" role="note">
        <strong>运营主体和联系信息待填写</strong>
        <p>本草案尚未生效。运营主体名称、隐私联系邮箱及受理渠道补齐并公示后，另行明确生效日期。</p>
      </aside>

      <p class="project-privacy-policy__intro">本政策说明“认真相遇”如何处理微信登录、资料建档、AI辅助匹配、线下约会及反馈中的个人信息。“我们”指正式公示的运营方。请重点阅读AI处理、资料展示范围及您的权利。</p>

      <section>
        <h2><span>01</span>收集哪些信息，用于什么目的</h2>
        <ul>
          <li><strong>登录与账号：</strong>通过微信登录凭证获取本小程序内的OpenID，关联账号；记录账号编号、登录时间和会话状态，用于识别本人、维持登录及防止越权访问。不会因此取得您的微信密码或好友列表。</li>
          <li><strong>资料与择偶期待：</strong>处理您填写的性别、自我介绍、择偶期待，以及其中主动提供的昵称、年龄、城市、职业、兴趣、婚恋与家庭计划，生成画像并判断双方适配情况。资料不足时可能无法完成建档或匹配，请勿填写无关的证件、金融账户、健康等敏感内容或他人隐私。</li>
          <li><strong>照片：</strong>仅在您主动从相册选择或拍摄后上传所选图片，用于个人资料及有效配对展示；拒绝相关权限不会读取其他照片，但缺少必要照片时无法开始匹配。照片不用于人脸识别或吸引力评分。</li>
          <li><strong>约会与反馈：</strong>保存您的见面意愿、手填时间和地址、方案选择、参加确认、会后回答及自愿备注，用于推进安排、记录进度和统计服务效果。地址不是设备定位信息。举报与拉黑记录用于处理安全问题。</li>
        </ul>
      </section>

      <section>
        <h2><span>02</span>AI如何处理您的资料</h2>
        <p>在您另行确认AI处理后，真实模型功能通过阿里云百炼处理自我介绍、择偶期待、结构化画像及双方匹配所需偏好，生成画像、适配分析与模拟对话。公开解释仅基于允许分享的事实。绑定手机号、微信凭证和照片不作为模型输入字段；文本会过滤可识别的联系方式，但请勿自行夹带此类内容。</p>
        <p>生成结果可能不准确，模拟对话不是真人聊天，推荐不代替您的选择。您可修改原文后重新生成，或拒绝、撤回AI处理；相应生成和新匹配功能会停止。明确标记的开发规则模式不向外部模型发送资料。</p>
      </section>

      <section>
        <h2><span>03</span>配对对象能看到什么</h2>
        <p>确认配对展示后，仅向有权访问该次配对的对象展示您选择分享的资料、照片及相应公开解释。原始自我介绍、私密择偶条件、完整联系方式和会后反馈不会直接展示。对方可看到为完成约会而提交的时间、地址及最终安排。撤回展示、删除照片或关系失效后，后续访问受限；已被对方自行保存的副本无法由本服务直接收回。</p>
      </section>

      <section>
        <h2><span>04</span>外部服务与信息提供</h2>
        <ul>
          <li><strong>微信平台／深圳市腾讯计算机系统有限公司：</strong>用于登录验证；真实文本安全检查会提交OpenID及待检文字。若另行启用并由您选择手机号绑定，微信换码获得的号码仅用于经授权的运营联系。参阅<a href="https://weixin.qq.com/cgi-bin/readtemplate?lang=zh_CN&amp;t=weixin_agreement&amp;s=privacy" target="_blank" rel="noopener noreferrer">微信隐私保护指引</a>。</li>
          <li><strong>阿里云百炼／通义云启（杭州）信息技术有限公司：</strong>通过服务端接口处理第二节所列AI输入并返回结果。其处理规则见<a href="https://terms.alicdn.com/legal-agreement/terms/privacy_policy_full/20230801173543354/20230801173543354.html" target="_blank" rel="noopener noreferrer">阿里云百炼隐私政策</a>。</li>
        </ul>
        <p>其他对外提供、转让或公开披露，须具备法定依据；依法需要单独同意的，另行征求。若新增接收方、用途或跨境处理，将先补充告知并履行相应程序。</p>
      </section>

      <section>
        <h2><span>05</span>可选联系方式与本地记录</h2>
        <p>手机号绑定以功能实际开放及单独授权为前提；拒绝不影响基本匹配。绑定号码加密保存，普通页面仅显示掩码，有专门权限的运营人员可为联系处理需要查看；解绑或撤回联系授权会清除号码信息。</p>
        <p>本地存储用于保存登录凭证、已查看记录状态及删除查询回执。服务端保存必要任务状态、调用耗时和错误类别，用于故障排查；统计使用资料完成、匹配、约会及反馈的业务事实，私密反馈不提供给配对对象。</p>
      </section>

      <section>
        <h2><span>06</span>保存与安全保护</h2>
        <p>信息保存在运营方配置的数据库和文件存储中，采用账号认证、资源归属及管理员权限控制。保存期限按提供服务、处理未完成事项和履行法定义务所必需的最短时间确定；目的完成或依法应删除时，删除或匿名化。备份、日志的具体周期和存储地域须在正式发布前确认公示，本草案不承诺统一的自动删除天数。</p>
      </section>

      <section>
        <h2><span>07</span>查阅、更正、撤回与注销</h2>
        <p>您可在“我的资料”“我的照片”查看、编辑资料或删除照片。对完整副本、更正已锁定信息、限制处理、撤回AI或展示授权及注销的申请，运营方核实身份后依法处理，并对无法满足的请求说明理由；专门受理渠道待第九节补齐后公布。撤回不影响此前合法处理的效力，也不等于已删除全部历史资料。</p>
        <p>注销申请受理后立即停止新匹配与展示、撤销登录；清理需经处理流程完成，不能以退出登录代替注销。清理范围包括微信身份关联、原文与画像、照片、联系方式、会话及本人反馈等；保留最少处理状态与必要业务事实，不恢复已清理的资料。删除查询回执在处理完成后30天失效，请妥善保存。</p>
      </section>

      <section>
        <h2><span>08</span>未成年人保护</h2>
        <p>本服务仅面向18周岁及以上用户，微信登录不代表已核验年龄。未满18周岁请勿提交资料或参与匹配；发现误收未成年人信息后，将核实情况并停止相关服务、依法清理。</p>
      </section>

      <section>
        <h2><span>09</span>政策更新与联系我们</h2>
        <p>涉及处理目的、信息种类、接收方或权利行使方式的重要变化，将通过页面提示等方式告知；依法需要重新同意的，取得同意后再处理。您有隐私疑问、投诉或权利请求，可通过正式公示的运营方渠道提出。</p>
        <dl class="project-privacy-policy__contact">
          <div><dt>运营主体</dt><dd>待填写</dd></div>
          <div><dt>隐私联系邮箱</dt><dd>待填写</dd></div>
          <div><dt>申请受理渠道</dt><dd>待补齐并公示</dd></div>
        </dl>
      </section>
    </article>`;
})();
