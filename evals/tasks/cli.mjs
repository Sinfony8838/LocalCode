export const cli = [
  {
    id:'cli-01', tags:['cross-module','validation'],
    prompt:'Option 和 Argument 的 choices(values, fold=false) 在 fold=true 时应按 toLowerCase 匹配字符串，返回首个匹配项的声明拼写。保留空串和空格，不改变候选列表与帮助文字。覆盖多值、无效输入和再次配置，默认仍严格匹配。',
    changes:['option','argument'].map(name=>[
      'lib/'+name+'.js',
      'choices(values) {\n    this.argChoices = values.slice();\n    this.parseArg = (arg, previous) => {',
      ...['if (fold) arg = arg.toUpperCase();',
        'if (fold) arg = arg.toLowerCase();',
        'if (fold) arg = this.argChoices.find(v=>v.toLowerCase()===arg.toLowerCase()) ?? arg;',
        'if (fold) { for (const v of this.argChoices) if (v.toLowerCase()===arg.toLowerCase()) { arg=v; break; } }']
        .map(body=>'choices(values, fold=false) {\n    this.argChoices = values.slice();\n    this.parseArg = (arg, previous) => {\n      '+body)
    ]),
    checks:[
      ['public',"opts(new Option('--fmt <v>').choices(['json'],true),['--fmt','JSON']).fmt",'json'],
      ['position',"new Command('run').addArgument(new Command().createArgument('<xs...>').choices(['Yes','NO'],true)).parse(['nO','yes'],{from:'user'}).processedArgs",[['NO','Yes']]],
      ['collision',"opts(new Option('-c <v...>').choices(['Red','red',''],true),['-c','red','','RED']).c",['Red','','Red']],
      ['space',"errorCode(new Option('-x <v>').choices(['a'],true),['-x',' A'])",'commander.invalidArgument'],
      ['reset',"errorCode(new Option('-x <v>').choices(['z'],true).choices(['a']),['-x','A'])",'commander.invalidArgument'],
      ['copy',"(()=>{const a=['Orm'];const o=new Option('-x <v>').choices(a,true);a.pop();return desc(o)})()", '(choices: "Orm")']
    ]
  },
  {
    id:'cli-02',tags:['cross-module','help'],
    prompt:'链式 Argument.hideHelp(hide=true) 只控制 Arguments 详情列表。隐藏项不得占用对齐宽度。排除隐藏项并应用旧式描述后，若有可见项带描述就按声明顺序列出所有可见项，否则不生成该列表。可重新显示。保留用法行和位置参数解析。',
    changes:[
      ['lib/argument.js','argRequired() {',
        ...['this.hidden=false','this.hidden=hide','this.hidden=hide','this.hidden=!!hide'].map(s=>'hideHelp(hide=true) { '+s+'; return this; }\n\n  argRequired() {')],
      ['lib/help.js','if (cmd.registeredArguments.find((argument) => argument.description)) {\n      return cmd.registeredArguments;\n    }',
        'if(cmd.registeredArguments.some(a=>a.description)) return cmd.registeredArguments;',
        'if(cmd.registeredArguments.some(a=>a.description)) return cmd.registeredArguments.filter(a=>!a.hidden);',
        'const visible=cmd.registeredArguments.filter(a=>!a.hidden); if(visible.some(a=>a.description)) return visible;',
        'if(cmd.registeredArguments.find(a=>!a.hidden&&a.description)) return cmd.registeredArguments.filter(a=>!a.hidden);']
    ],
    checks:[
      ['public',"new Help().visibleArguments(new Command().argument('<x>','input').addArgument(new Command().createArgument('[y]','internal').hideHelp())).map(a=>a.name())",['x']],
      ['only',"new Help().visibleArguments(new Command().argument('<x>').addArgument(new Command().createArgument('[y]','internal').hideHelp())).length",0],
      ['legacy',"new Help().visibleArguments(new Command().description('run',{x:'legacy'}).argument('<x>').argument('[y]')).map(a=>a.description)",['legacy','']],
      ['toggle',"new Help().visibleArguments(new Command().addArgument(new Command().createArgument('[x]','ok').hideHelp().hideHelp(false))).length",1],
      ['width',"new Help().longestArgumentTermLength(new Command().argument('<x>','text').addArgument(new Command().createArgument('[longer]','hidden').hideHelp()), new Help())",1],
      ['parse',"new Command('run').addArgument(new Command().createArgument('<x>').hideHelp()).parse(['hi'],{from:'user'}).processedArgs",['hi']],
      ['usage',"new Command('run').addArgument(new Command().createArgument('<x>').hideHelp()).usage().includes('<x>')",true]
    ]
  },
  {
    id:'cli-03',tags:['precedence','source'],
    prompt:'修复嵌套命令的 optsWithGlobals(localFirst=false) 和 getOptionValueSourceWithGlobals(key,localFirst=false)。true 时最近层级的自有选项键优先，来源取自同层，手动设置无来源时应返回 undefined，保留假值。默认仍按原逻辑全局优先。不得修改各层数据。',
    changes:[
      ['lib/command.js','optsWithGlobals() {',
        ...['','if(localFirst) return Object.assign({},this.parent?.opts(),this.opts());',
          'if(localFirst) return this._getCommandAndAncestors().reduceRight((r,c)=>Object.assign(r,c.opts()),{});',
          'if(localFirst) return Object.assign({},...this._getCommandAndAncestors().reverse().map(c=>c.opts()));']
          .map(s=>'optsWithGlobals(localFirst=false) { '+s)],
      ['lib/command.js','getOptionValueSourceWithGlobals(key) {',
        ...['','if(localFirst) return this.getOptionValueSource(key) ?? this.parent?.getOptionValueSource(key);',
          'if(localFirst) return this._getCommandAndAncestors().find(c=>Object.hasOwn(c.opts(),key))?.getOptionValueSource(key);',
          'if(localFirst){for(const c of this._getCommandAndAncestors()) if(Object.keys(c.opts()).includes(key))return c.getOptionValueSource(key); return undefined;}']
          .map(s=>'getOptionValueSourceWithGlobals(key,localFirst=false) { '+s)]
    ],
    checks:[
      ['public',"new Command('r').setOptionValue('x',1).command('c').setOptionValue('x',0).optsWithGlobals(true).x",0],
      ['depth',"new Command('r').setOptionValue('x',1).command('c').setOptionValue('y',false).command('z').optsWithGlobals(true)",{x:1,y:false}],
      ['unknown',"new Command('r').setOptionValueWithSource('x',1,'env').command('c').setOptionValue('x','').getOptionValueSourceWithGlobals('x',true)===undefined",true],
      ['nearest',"new Command('r').setOptionValueWithSource('x',1,'env').command('c').setOptionValueWithSource('x',0,'cli').command('z').getOptionValueSourceWithGlobals('x',true)",'cli'],
      ['default',"(()=>{const c=new Command('r').setOptionValueWithSource('x',1,'env').command('c').setOptionValueWithSource('x',0,'cli');c.optsWithGlobals(true);return [c.opts().x,c.optsWithGlobals().x,c.getOptionValueSourceWithGlobals('x',false)]})()",[0,1,'env']]
    ]
  }
];
