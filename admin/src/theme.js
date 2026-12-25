// 与现有页面同色系：teal #237a62 / warm #cf5c46 / 米白底（`M012` §2.3）。
// 字体走系统栈，不引远程字体。

import { defaultTheme } from 'react-admin';

export const theme = {
  ...defaultTheme,
  palette: {
    ...defaultTheme.palette,
    primary: { main: '#237a62', contrastText: '#ffffff' },
    secondary: { main: '#cf5c46', contrastText: '#ffffff' },
    background: { default: '#faf8f3', paper: '#ffffff' },
  },
  typography: {
    fontFamily:
      '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, "Segoe UI", sans-serif',
    fontSize: 14,
  },
};
