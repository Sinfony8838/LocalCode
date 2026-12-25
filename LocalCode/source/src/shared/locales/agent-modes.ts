export const agentModeTranslations: Record<string, readonly [string, string, string]> = {
  "Agent 调度": ["Agent scheduling", "エージェントの割り当て", "에이전트 스케줄링"],
  "Auto（High）": ["Auto (High)", "Auto（High）", "Auto (High)"],
  "仅使用主 Agent": ["Main agent only", "メインエージェントのみ", "기본 에이전트만 사용"],
  "按需只读调查，本地模型串行处理请求": [
    "Read-only checks as needed. Local model requests run one at a time.",
    "必要に応じて読み取り専用で調査します。ローカルモデルはリクエストを順に処理します。",
    "필요할 때 읽기 전용으로 조사합니다. 로컬 모델은 요청을 한 번에 하나씩 처리합니다."
  ],
  "优先只读复核，本地模型串行处理请求": [
    "Prioritizes read-only review. Local model requests run one at a time.",
    "読み取り専用の再確認を優先します。ローカルモデルはリクエストを順に処理します。",
    "읽기 전용 검토를 우선합니다. 로컬 모델은 요청을 한 번에 하나씩 처리합니다."
  ],
  "按需只读调查，可能增加模型请求和费用": [
    "Read-only checks as needed. May send extra model requests and increase costs.",
    "必要に応じて読み取り専用で調査します。モデルへのリクエストや費用が増える場合があります。",
    "필요할 때 읽기 전용으로 조사합니다. 모델 요청과 비용이 늘어날 수 있습니다."
  ],
  "优先并行只读复核，可能增加模型请求和费用": [
    "Prioritizes parallel read-only review. May send extra model requests and increase costs.",
    "読み取り専用での並行調査を優先します。モデルへのリクエストや費用が増える場合があります。",
    "병렬 읽기 전용 검토를 우선합니다. 모델 요청과 비용이 늘어날 수 있습니다."
  ],
  "选择示例填入草稿，编辑后再发送。": [
    "Choose an example to edit before sending.",
    "例を選ぶと下書きに入ります。編集してから送信できます。",
    "예시를 선택해 초안에 넣고 편집한 후 보내세요."
  ],
  "示例仅在草稿为空时可用。": [
    "Examples are available when the draft is empty.",
    "下書きが空のときに例を選べます。",
    "초안이 비어 있을 때만 예시를 선택할 수 있습니다."
  ],
  "追踪入口调用": ["Trace a call", "呼び出しをたどる", "호출 추적"],
  "查找测试用例": ["Find a test", "テストを探す", "테스트 찾기"],
  "检查边界条件": ["Check an edge case", "境界条件を調べる", "경계 조건 확인"],
  "从项目入口追踪一次函数调用，给出调用处和定义处的相对路径与行号。无法确认时说明原因。不要修改文件或运行命令。": [
    "Trace a function call from the project entry point. Give the relative paths and line numbers of the call and the definition. Explain any uncertainty. Do not edit files or run commands.",
    "プロジェクトのエントリーポイントから関数呼び出しを一つたどり、呼び出し元と定義の相対パスと行番号を示してください。確認できない場合は理由を説明してください。ファイルの変更やコマンドの実行はしないでください。",
    "프로젝트 진입점에서 함수 호출 하나를 추적해 호출부와 정의의 상대 경로와 줄 번호를 알려 주세요. 확인할 수 없다면 이유를 설명해 주세요. 파일을 수정하거나 명령을 실행하지 마세요."
  ],
  "找出一条测试，说明它验证了什么，给出断言和对应实现的相对路径与行号。找不到时说明查过的范围。不要修改文件或运行命令。": [
    "Find a test and explain what it checks. Give the relative paths and line numbers of the assertion and the corresponding implementation. If you cannot find one, describe where you looked. Do not edit files or run commands.",
    "テストを一つ探し、何を検証するのか説明してください。アサーションと対応する実装の相対パスと行番号を示してください。見つからなければ調べた範囲を教えてください。ファイルの変更やコマンドの実行はしないでください。",
    "테스트 하나를 찾아 무엇을 검증하는지 설명해 주세요. 검증문과 해당 구현의 상대 경로와 줄 번호를 알려 주세요. 찾지 못했다면 어디를 살펴봤는지 설명해 주세요. 파일을 수정하거나 명령을 실행하지 마세요."
  ],
  "检查一处边界条件，给出示例输入、预期行为和代码依据，附相对路径与行号。标出尚未验证的推断。不要修改文件或运行命令。": [
    "Review an edge case. Give an example input, expected behavior and supporting code with the relative path and line number. Flag any unverified assumptions. Do not edit files or run commands.",
    "境界条件を一つ調べ、入力例、期待される動作、根拠となるコードを相対パスと行番号付きで示してください。未検証の推測は明記してください。ファイルの変更やコマンドの実行はしないでください。",
    "경계 조건 하나를 점검해 예시 입력, 예상 동작과 근거 코드를 상대 경로와 줄 번호와 함께 알려 주세요. 검증하지 않은 추론은 따로 표시해 주세요. 파일을 수정하거나 명령을 실행하지 마세요."
  ],
  "子 Agent 工具调用 {count} 次": ["Subagent tool calls: {count}", "サブエージェントのツール呼び出し {count} 回", "하위 에이전트 도구 호출 {count}회"],
  "续做沿用调度档位 {mode}": ["Resuming keeps the {mode} scheduling mode.", "再開時は割り当て設定 {mode} を引き継ぎます。", "재개 시 {mode} 스케줄링 모드를 유지합니다."],
  "请求批准": [
    "Ask for approval",
    "承認を求める",
    "승인 요청"
  ],
  "终端命令与外部路径请求批准": [
    "Ask before terminal commands and external paths",
    "端末コマンドと外部パスで承認を求めます",
    "터미널 명령과 외부 경로에 승인 요청"
  ],
  "帮我批准": [
    "Approve with rules",
    "ルールで承認",
    "규칙으로 승인"
  ],
  "按已授权规则批准，其他操作询问": [
    "Approve authorized rules; ask for other actions",
    "許可済みルールを承認し、他は確認します",
    "허용된 규칙은 승인하고 나머지는 질문"
  ],
  "完全访问权限": [
    "Full access",
    "フルアクセス",
    "전체 액세스"
  ],
  "跳过常规审批，以当前用户权限执行": [
    "Skip routine approval using current user permissions",
    "通常の承認を省略し、現在のユーザー権限で実行",
    "일반 승인을 생략하고 현재 사용자 권한으로 실행"
  ],
  "关闭图片预览": [
    "Close image preview",
    "画像プレビューを閉じる",
    "이미지 미리보기 닫기"
  ],
  "待发送附件": [
    "Draft attachments",
    "送信前の添付",
    "전송할 첨부"
  ],
  "消息附件": [
    "Message attachments",
    "メッセージの添付",
    "메시지 첨부"
  ],
  "只读文件夹": [
    "Read-only folder",
    "読み取り専用フォルダー",
    "읽기 전용 폴더"
  ],
  "移除附件": [
    "Remove attachment",
    "添付を削除",
    "첨부 제거"
  ],
  "设置目标": [
    "Set a goal",
    "目標を設定",
    "목표 설정"
  ],
  "关闭目标设置": [
    "Close goal settings",
    "目標設定を閉じる",
    "목표 설정 닫기"
  ],
  "让 Agent 持续推进这项工作，直到完成、需要你的输入或达到预算。": [
    "Keep working until complete, input is needed, or the budget is reached.",
    "完了、入力待ち、または予算上限まで作業を続けます。",
    "완료, 입력 필요 또는 예산 도달까지 작업을 계속합니다."
  ],
  "你希望完成什么？": [
    "What would you like to achieve?",
    "何を達成しますか？",
    "무엇을 완료하고 싶으신가요?"
  ],
  "目标内容": [
    "Goal objective",
    "目標の内容",
    "목표 내용"
  ],
  "例如：完成这个项目的功能实现与测试，并修复发现的问题。": [
    "For example: implement and test this feature, fixing any issues found.",
    "例：機能を実装してテストし、見つかった問題を修正する。",
    "예: 기능을 구현하고 테스트하며 발견된 문제를 수정하세요."
  ],
  "有效运行预算（小时）": [
    "Active runtime budget (hours)",
    "有効実行時間の予算（時間）",
    "실제 실행 예산(시간)"
  ],
  "目标运行预算": [
    "Goal runtime budget",
    "目標の実行予算",
    "목표 실행 예산"
  ],
  "等待审批、等待回答、排队及暂停不计时。重启应用后需要手动恢复。": [
    "Approval waits, questions, queues and pauses do not count. Resume manually after restart.",
    "承認待ち、回答待ち、待機列、一時停止は含みません。再起動後は手動で再開します。",
    "승인·답변 대기, 대기열 및 일시정지는 제외됩니다. 재시작 후 직접 재개하세요."
  ],
  "添加目标": [
    "Add goal",
    "目標を追加",
    "목표 추가"
  ],
  "正在添加附件…": [
    "Adding attachments…",
    "添付を追加中…",
    "첨부 추가 중…"
  ],
  "添加附件或模式": [
    "Add attachments or modes",
    "添付やモードを追加",
    "첨부 또는 모드 추가"
  ],
  "审批模式": [
    "Approval mode",
    "承認モード",
    "승인 모드"
  ],
  "计划": [
    "Plan",
    "計画",
    "계획"
  ],
  "编辑待发送目标": [
    "Edit draft goal",
    "送信前の目標を編集",
    "전송할 목표 편집"
  ],
  "目标": [
    "Goal",
    "目標",
    "목표"
  ],
  "移除待发送目标": [
    "Remove draft goal",
    "送信前の目標を削除",
    "전송할 목표 제거"
  ],
  "松开以添加文件": [
    "Drop files to attach",
    "ドロップしてファイルを添付",
    "파일을 놓아 첨부"
  ],
  "当前模型尚未启用图片能力。请选择支持图片的模型，或在模型设置中确认其图片能力。": [
    "Image input is not enabled. Choose a vision model or confirm support in model settings.",
    "画像入力が無効です。対応モデルを選ぶか、設定で画像対応を確認してください。",
    "이미지 입력이 비활성화되어 있습니다. 지원 모델을 선택하거나 모델 설정을 확인하세요."
  ],
  "目标模式需要外部模型。请切换模型，或移除待发送目标。": [
    "Goals require an external model. Switch models or remove the draft goal.",
    "目標には外部モデルが必要です。モデルを切り替えるか目標を削除してください。",
    "목표에는 외부 모델이 필요합니다. 모델을 전환하거나 목표를 제거하세요."
  ],
  "图片和文件": [
    "Images and files",
    "画像とファイル",
    "이미지와 파일"
  ],
  "添加图片、代码或文本文件": [
    "Attach images, code or text files",
    "画像、コード、テキストを添付",
    "이미지, 코드 또는 텍스트 파일 첨부"
  ],
  "文件夹": [
    "Folder",
    "フォルダー",
    "폴더"
  ],
  "添加只读文件夹上下文": [
    "Attach read-only folder context",
    "読み取り専用フォルダーを添付",
    "읽기 전용 폴더 컨텍스트 첨부"
  ],
  "本地 Ollama 暂不支持目标模式": [
    "Goals are unavailable for local Ollama",
    "ローカル Ollama は目標モード非対応です",
    "로컬 Ollama는 목표 모드를 지원하지 않습니다"
  ],
  "可在目标卡片中暂停、恢复或清除目标": [
    "Pause, resume or clear the goal in its card",
    "目標カードで一時停止、再開、削除できます",
    "목표 카드에서 일시정지, 재개 또는 제거"
  ],
  "切换外部模型后可用": [
    "Available with an external model",
    "外部モデルで利用可能",
    "외부 모델로 전환 후 사용 가능"
  ],
  "当前会话已有目标": [
    "This chat already has a goal",
    "このチャットには目標があります",
    "현재 채팅에 목표가 있습니다"
  ],
  "设置要持续完成的工作": [
    "Set an objective to keep working toward",
    "継続して取り組む目標を設定",
    "지속해서 진행할 목표 설정"
  ],
  "计划模式": [
    "Plan mode",
    "計画モード",
    "계획 모드"
  ],
  "关闭计划模式": [
    "Turn off plan mode",
    "計画モードを終了",
    "계획 모드 끄기"
  ],
  "讨论方案，确认后再实施": [
    "Discuss a plan, then approve implementation",
    "計画を相談し、確認後に実装",
    "계획을 논의하고 확인 후 구현"
  ],
  "计划模式始终只读。权限设置在下一次发送时生效。": [
    "Plan mode is always read-only. Permission changes apply to the next send.",
    "計画モードは常に読み取り専用です。権限の変更は次の送信で適用されます。",
    "계획 모드는 항상 읽기 전용입니다. 권한 변경은 다음 전송에 적용됩니다."
  ],
  "操作审批": [
    "Action approval",
    "操作の承認",
    "작업 승인"
  ],
  "这条命令需要你的批准": [
    "This command needs your approval",
    "このコマンドには承認が必要です",
    "이 명령에는 승인이 필요합니다"
  ],
  "这次文件修改需要你的批准": [
    "This file change needs your approval",
    "このファイル変更には承認が必要です",
    "이 파일 변경에는 승인이 필요합니다"
  ],
  "这次读取需要你的批准": [
    "This read needs your approval",
    "この読み取りには承認が必要です",
    "이 읽기에는 승인이 필요합니다"
  ],
  "请确认操作的文件与范围": [
    "Review the file and action scope",
    "ファイルと操作範囲を確認してください",
    "파일 및 작업 범위를 확인하세요"
  ],
  "本会话授权仅适用于相同的完整命令和工作目录。": [
    "Chat permission applies only to the exact command and working directory.",
    "このチャットの許可は同一コマンド全体と作業ディレクトリにのみ適用されます。",
    "이 채팅의 허용은 동일한 전체 명령과 작업 디렉터리에만 적용됩니다."
  ],
  "本会话授权仅适用于同一路径的相同操作。": [
    "Chat permission applies only to the same action on the same path.",
    "このチャットの許可は同じパスの同じ操作にのみ適用されます。",
    "이 채팅의 허용은 같은 경로의 같은 작업에만 적용됩니다."
  ],
  "本会话允许此范围": [
    "Allow this scope for this chat",
    "このチャットでこの範囲を許可",
    "이 채팅에서 이 범위 허용"
  ],
  "允许这一次": [
    "Allow once",
    "今回のみ許可",
    "이번만 허용"
  ],
  "需要你的回答": [
    "Your answer is needed",
    "回答が必要です",
    "답변이 필요합니다"
  ],
  "继续之前，需要你做个选择": [
    "Choose how to proceed",
    "続行する前に選択してください",
    "계속하기 전에 선택해주세요"
  ],
  "可以选择选项，也可以输入自己的回答。": [
    "Select an option or enter your own answer.",
    "選択肢を選ぶか、自由に回答できます。",
    "옵션을 선택하거나 직접 답변할 수 있습니다."
  ],
  "补充其他回答…": [
    "Add another answer…",
    "回答を追加…",
    "추가 답변…"
  ],
  "或输入自己的回答…": [
    "Or enter your own answer…",
    "または自由に回答…",
    "또는 직접 답변…"
  ],
  "暂不回答": [
    "Skip for now",
    "今は回答しない",
    "나중에 답변"
  ],
  "提交回答": [
    "Submit answers",
    "回答を送信",
    "답변 제출"
  ],
  "实施计划": [
    "Implementation plan",
    "実装計画",
    "구현 계획"
  ],
  "已确认的计划": [
    "Accepted plan",
    "承認済み計画",
    "확인된 계획"
  ],
  "计划已准备好": [
    "Plan ready",
    "計画の準備完了",
    "계획 준비 완료"
  ],
  "确认后，Agent 将开始实施。": [
    "Approve to start implementation.",
    "承認すると実装を開始します。",
    "확인하면 구현을 시작합니다."
  ],
  "继续修改": [
    "Revise plan",
    "計画を修正",
    "계획 수정"
  ],
  "开始实施": [
    "Start implementation",
    "実装を開始",
    "구현 시작"
  ],
  "进行中": [
    "Active",
    "進行中",
    "진행 중"
  ],
  "已暂停": [
    "Paused",
    "一時停止",
    "일시정지됨"
  ],
  "等待处理": [
    "Needs attention",
    "対応待ち",
    "처리 대기"
  ],
  "预算已用完": [
    "Budget exhausted",
    "予算上限に到達",
    "예산 소진"
  ],
  "额度受限": [
    "Usage limited",
    "使用制限",
    "사용량 제한"
  ],
  "当前目标": [
    "Current goal",
    "現在の目標",
    "현재 목표"
  ],
  "暂停目标": [
    "Pause goal",
    "目標を一時停止",
    "목표 일시정지"
  ],
  "恢复目标": [
    "Resume goal",
    "目標を再開",
    "목표 재개"
  ],
  "清除目标": [
    "Clear goal",
    "目標を削除",
    "목표 제거"
  ],
  "先确认计划后再继续目标": [
    "Accept the plan before continuing the goal",
    "計画を承認してから目標を再開してください",
    "계획을 확인한 후 목표를 계속하세요"
  ],
  "请先切换外部模型": [
    "Switch to an external model first",
    "先に外部モデルへ切り替えてください",
    "먼저 외부 모델로 전환하세요"
  ],
  "调整预算": [
    "Adjust budget",
    "予算を調整",
    "예산 조정"
  ],
  "目标有效运行预算": [
    "Goal active runtime budget",
    "目標の有効実行時間予算",
    "목표 실제 실행 예산"
  ],
  "计划阶段不会自动续跑，确认实施后继续推进。": [
    "Plan mode does not auto-continue. Accept implementation to proceed.",
    "計画段階では自動続行しません。実装を承認して続けてください。",
    "계획 단계에서는 자동으로 계속하지 않습니다. 구현 확인 후 진행하세요."
  ],
  "预算（小时）": [
    "Budget (hours)",
    "予算（時間）",
    "예산(시간)"
  ],
  "调整目标预算": [
    "Adjust goal budget",
    "目標の予算を調整",
    "목표 예산 조정"
  ],
  "支持图片输入": [
    "Supports image input",
    "画像入力に対応",
    "이미지 입력 지원"
  ],
  "本地模型图片能力由应用检测。": [
    "Local image support is detected by the app.",
    "ローカルモデルの画像対応はアプリが検出します。",
    "로컬 모델의 이미지 지원은 앱에서 감지합니다."
  ],
  "请按供应商的模型能力填写；未启用时不能发送图片。": [
    "Confirm provider support. Images cannot be sent while disabled.",
    "プロバイダーの対応を確認してください。無効時は画像を送信できません。",
    "제공업체의 모델 지원을 확인하세요. 비활성화 시 이미지를 전송할 수 없습니다."
  ],
  "外部模型 · 使用你选择的供应商": [
    "External model · selected provider",
    "外部モデル · 選択したプロバイダー",
    "외부 모델 · 선택한 제공업체"
  ],
  "等待回答": [
    "Waiting for answers",
    "回答待ち",
    "답변 대기"
  ],
  "图片预览 {name}": [
    "Image preview {name}",
    "画像プレビュー {name}",
    "이미지 미리보기 {name}"
  ],
  "预览图片 {name}": [
    "Preview image {name}",
    "画像をプレビュー {name}",
    "이미지 미리보기 {name}"
  ],
  "移除附件 {name}": [
    "Remove attachment {name}",
    "添付を削除 {name}",
    "첨부 제거 {name}"
  ],
  "支持图片输入 {number}": [
    "Supports image input {number}",
    "画像入力に対応 {number}",
    "이미지 입력 지원 {number}"
  ],
  "已用 {used} / {budget}": [
    "Used {used} / {budget}",
    "使用済み {used} / {budget}",
    "사용 {used} / {budget}"
  ],
  "{hours} 小时 {minutes} 分": [
    "{hours}h {minutes}m",
    "{hours}時間 {minutes}分",
    "{hours}시간 {minutes}분"
  ],
  "{minutes} 分钟": [
    "{minutes} minutes",
    "{minutes}分",
    "{minutes}분"
  ],
  "审批选项": [
    "Approval options",
    "承認オプション",
    "승인 옵션"
  ],
  "应如何批准 LocalCode 操作？": [
    "How should LocalCode actions be approved?",
    "LocalCode の操作をどう承認しますか？",
    "LocalCode 작업을 어떻게 승인할까요?"
  ],
  "计划模式：先讨论方案，确认后实施": [
    "Plan mode: discuss the approach first, then implement after confirmation",
    "プランモード：先に方針を相談し、確認後に実装します",
    "계획 모드: 먼저 방안을 논의하고 확인 후 구현합니다"
  ],
  "问题 {number}": [
    "Question {number}",
    "質問 {number}",
    "질문 {number}"
  ],
  "{label}：自定义回答": [
    "{label}: Custom answer",
    "{label}：自由記述",
    "{label}: 직접 입력"
  ]
};
