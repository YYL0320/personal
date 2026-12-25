// react-admin 的 authProvider（`M012` §3）：单用户，权限恒 admin。
// 登录态只认 /auth/me；401 一律抛给 react-admin 去跳登录页。

import { apiClient, ApiError } from './apiClient.js';

export const authProvider = {
  async login({ username, password }) {
    await apiClient.login(username, password);
    return { redirectTo: '/dashboard' };
  },
  async logout() {
    await apiClient.logout();
    return '/login';
  },
  async checkAuth() {
    try {
      await apiClient.me();
    } catch (e) {
      const err = new Error('未登录');
      err.status = 401;
      throw err;
    }
  },
  async checkError(error) {
    if (error instanceof ApiError && error.status === 401) return Promise.reject();
    return Promise.resolve();
  },
  async getIdentity() {
    const me = await apiClient.me();
    return { id: me.user, fullName: me.user };
  },
  async getPermissions() {
    return 'admin';
  },
};
