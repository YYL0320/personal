// 管理后台入口（`M012` §2.3 / §4.1）：react-admin + 既有 BFF，路由前缀 /admin。
// P1 的十个一级页面都是只读；写动作在 P2 / P3，页面按状态词显示未实现。

import { Admin, Resource } from 'react-admin';
import { dataProvider } from './dataProvider.js';
import { authProvider } from './authProvider.js';
import { theme } from './theme.js';
import Dashboard from './pages/Dashboard.jsx';
import Health from './pages/Health.jsx';
import Patients from './pages/Patients.jsx';
import Sessions from './pages/Sessions.jsx';
import Memory from './pages/Memory.jsx';
import Library from './pages/Library.jsx';
import Eval from './pages/Eval.jsx';
import Persona from './pages/Persona.jsx';
import Audit from './pages/Audit.jsx';
import Settings from './pages/Settings.jsx';

const resources = [
  ['dashboard', Dashboard, '仪表盘'],
  ['health', Health, '健康状况'],
  ['patients', Patients, '患者'],
  ['sessions', Sessions, '会话'],
  ['memory', Memory, '记忆'],
  ['library', Library, '资料中心'],
  ['eval', Eval, '评测'],
  ['persona', Persona, '人格'],
  ['audit', Audit, '审计'],
  ['settings', Settings, '设置'],
];

export default function App() {
  // react-admin 5 默认用 hash 路由：`basename` 会跟 hash 路由的路径语义冲突（`#/` 不以 `/admin` 开头），
  // 整页会不渲染。这里不传 basename，URL 形如 `/admin/#/sessions`，静态路径仍在 `/admin/` 下。
  return (
    <Admin dataProvider={dataProvider} authProvider={authProvider} theme={theme} requireAuth>
      {resources.map(([name, List, label]) => (
        <Resource key={name} name={name} list={List} options={{ label }} />
      ))}
    </Admin>
  );
}
