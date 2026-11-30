/** `sidebar` namespace dictionaries for shell controls and global panels. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'panels.unpinTooltip': '从左侧栏取消固定',
  'panels.unpin': '从侧边栏取消固定{name}',
  'session.new': '新会话',
  'session.new.label': '新建会话',
  'session.add': '新增会话',
  'session.fresh': '新增全新会话',
  'session.inGroup': '分组下新增会话',
  'toggle.open': '打开侧边栏',
  'toggle.collapse': '收起侧边栏',
  'panels.label': '全局面板',
  'navigation.label': '导航',
  'panels.more': '更多',
  'version.copied': '版本号复制成功',
  'deployment.switch': '切换到 {name} 部署',
  'deployment.current': '当前部署：{name}',
  'modellaunch.backToMlt': '返回 MLT',
} satisfies Record<string, string>

/** The sidebar namespace key union. */
export type SidebarKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'panels.unpinTooltip': 'Unpin from left sidebar',
  'panels.unpin': 'Unpin {name} from sidebar',
  'session.new': 'New Session',
  'session.new.label': 'New session',
  'session.add': 'New session',
  'session.fresh': 'Start a fresh session',
  'session.inGroup': 'New session in group',
  'toggle.open': 'Open sidebar',
  'toggle.collapse': 'Collapse sidebar',
  'panels.label': 'Global panels',
  'navigation.label': 'Navigation',
  'panels.more': 'More',
  'version.copied': 'Version copied',
  'deployment.switch': 'Switch to the {name} deployment',
  'deployment.current': 'Current deployment: {name}',
  'modellaunch.backToMlt': 'Back to MLT',
} satisfies Record<SidebarKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'panels.unpinTooltip': '左サイドバーから固定解除',
  'panels.unpin': '{name}をサイドバーから固定解除',
  'session.new': '新規セッション',
  'session.new.label': '新規セッション',
  'session.add': '新規セッション',
  'session.fresh': '独立した新規セッション',
  'session.inGroup': 'グループ内に新規セッション',
  'toggle.open': 'サイドバーを開く',
  'toggle.collapse': 'サイドバーを折りたたむ',
  'panels.label': 'グローバルパネル',
  'navigation.label': 'ナビゲーション',
  'panels.more': 'その他',
  'version.copied': 'バージョンをコピーしました',
  'deployment.switch': '{name} デプロイに切り替える',
  'deployment.current': '現在のデプロイ: {name}',
  'modellaunch.backToMlt': 'MLT に戻る',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'panels.unpinTooltip': 'Desanclar de la barra lateral izquierda',
  'panels.unpin': 'Desfijar {name} de la barra lateral',
  'session.new': 'Nueva sesión',
  'session.new.label': 'Nueva sesión',
  'session.add': 'Nueva sesión',
  'session.fresh': 'Iniciar sesión independiente',
  'session.inGroup': 'Nueva sesión en el grupo',
  'toggle.open': 'Abrir barra lateral',
  'toggle.collapse': 'Contraer barra lateral',
  'panels.label': 'Paneles globales',
  'navigation.label': 'Navegación',
  'panels.more': 'Más',
  'version.copied': 'Versión copiada',
  'deployment.switch': 'Cambiar al despliegue {name}',
  'deployment.current': 'Despliegue actual: {name}',
  'modellaunch.backToMlt': 'Volver a MLT',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'panels.unpinTooltip': "Retirer l'épingle de la barre latérale gauche",
  'panels.unpin': 'Désépingler {name} de la barre latérale',
  'session.new': 'Nouvelle séance',
  'session.new.label': 'Nouvelle séance',
  'session.add': 'Nouvelle séance',
  'session.fresh': 'Démarrer une séance indépendante',
  'session.inGroup': 'Nouvelle séance dans le groupe',
  'toggle.open': 'Ouvrir la barre latérale',
  'toggle.collapse': 'Réduire la barre latérale',
  'panels.label': 'Panneaux globaux',
  'navigation.label': 'Navigation',
  'panels.more': 'Plus',
  'version.copied': 'Version copiée',
  'deployment.switch': 'Passer au déploiement {name}',
  'deployment.current': 'Déploiement actuel : {name}',
  'modellaunch.backToMlt': 'Retour à MLT',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'panels.unpinTooltip': 'Von der linken Seitenleiste lösen',
  'panels.unpin': '{name} von der Seitenleiste lösen',
  'session.new': 'Neue Sitzung',
  'session.new.label': 'Neue Sitzung',
  'session.add': 'Neue Sitzung',
  'session.fresh': 'Unabhängige Sitzung starten',
  'session.inGroup': 'Neue Sitzung in der Gruppe',
  'toggle.open': 'Seitenleiste öffnen',
  'toggle.collapse': 'Seitenleiste einklappen',
  'panels.label': 'Globale Bereiche',
  'navigation.label': 'Navigation',
  'panels.more': 'Mehr',
  'version.copied': 'Version kopiert',
  'deployment.switch': 'Zur Bereitstellung {name} wechseln',
  'deployment.current': 'Aktuelle Bereitstellung: {name}',
  'modellaunch.backToMlt': 'Zurück zu MLT',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'panels.unpinTooltip': 'Открепить от левой боковой панели',
  'panels.unpin': 'Открепить {name} от боковой панели',
  'session.new': 'Новая сессия',
  'session.new.label': 'Новая сессия',
  'session.add': 'Новая сессия',
  'session.fresh': 'Начать отдельную сессию',
  'session.inGroup': 'Новая сессия в группе',
  'toggle.open': 'Открыть боковую панель',
  'toggle.collapse': 'Свернуть боковую панель',
  'panels.label': 'Глобальные панели',
  'navigation.label': 'Навигация',
  'panels.more': 'Ещё',
  'version.copied': 'Версия скопирована',
  'deployment.switch': 'Переключиться на развёртывание {name}',
  'deployment.current': 'Текущее развёртывание: {name}',
  'modellaunch.backToMlt': 'Назад в MLT',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'panels.unpinTooltip': 'Soltar da barra lateral esquerda',
  'panels.unpin': 'Desafixar {name} da barra lateral',
  'session.new': 'Nova sessão',
  'session.new.label': 'Nova sessão',
  'session.add': 'Nova sessão',
  'session.fresh': 'Iniciar sessão independente',
  'session.inGroup': 'Nova sessão no grupo',
  'toggle.open': 'Abrir barra lateral',
  'toggle.collapse': 'Recolher barra lateral',
  'panels.label': 'Painéis globais',
  'navigation.label': 'Navegação',
  'panels.more': 'Mais',
  'version.copied': 'Versão copiada',
  'deployment.switch': 'Mudar para a implantação {name}',
  'deployment.current': 'Implantação atual: {name}',
  'modellaunch.backToMlt': 'Voltar ao MLT',
} satisfies Record<keyof typeof en, string>
