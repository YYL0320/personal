// 取数 hook：页面自己管 loading / error / 状态词，不走 react-admin 的 dataProvider。
// 统一读信封 `{ok,data,total,status,note,generated_at}`。

import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '../apiClient.js';

export function useApi(path) {
  const [state, setState] = useState({ data: null, loading: Boolean(path), error: null, status: null, note: '', total: null });

  const load = useCallback(async () => {
    if (!path) {
      setState({ data: null, loading: false, error: null, status: null, note: '', total: null });
      return;
    }
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const body = await apiClient.request(path);
      setState({
        data: body?.data ?? null,
        loading: false,
        error: null,
        status: body?.status ?? null,
        note: body?.note ?? '',
        total: body?.total ?? null,
        raw: body ?? null,
      });
    } catch (e) {
      setState({ data: null, loading: false, error: e, status: null, note: '', total: null });
    }
  }, [path]);

  useEffect(() => {
    load();
  }, [load]);

  return { ...state, reload: load };
}
