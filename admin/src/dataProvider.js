// 通用 REST 适配（`M012` §2.3）：P0 的数据端点还没接，页面也不取数；
// 真正接上后由 `runtime/admin.mjs` 的列表契约提供 {data,total}。

import { apiClient, ApiError } from './apiClient.js';

const notImplemented = (resource) => {
  const e = new ApiError(501, 'not_implemented', `${resource || '该资源'} 的数据端点属 admin-console-p1`);
  return Promise.reject(e);
};

const query = ({ pagination = {}, sort = {}, filter = {} } = {}) => {
  const p = new URLSearchParams();
  p.set('page', String(pagination.page ?? 1));
  p.set('per_page', String(pagination.perPage ?? 25));
  if (sort.field) {
    p.set('sort', String(sort.field));
    p.set('order', String(sort.order ?? 'ASC'));
  }
  for (const [k, v] of Object.entries(filter)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  return p.toString();
};

export const dataProvider = {
  async getList(resource, params) {
    if (resource === 'dashboard') return { data: [], total: 0 };
    const r = await apiClient.request(`/${resource}?${query(params)}`);
    return { data: r?.data ?? [], total: r?.total ?? 0 };
  },
  async getOne(resource, { id }) {
    if (resource === 'dashboard') return notImplemented(resource);
    return { data: await apiClient.request(`/${resource}/${encodeURIComponent(id)}`) };
  },
  async getMany(resource) {
    return notImplemented(resource);
  },
  async getManyReference(resource) {
    return notImplemented(resource);
  },
  async create(resource) {
    return notImplemented(resource);
  },
  async update(resource) {
    return notImplemented(resource);
  },
  async updateMany(resource) {
    return notImplemented(resource);
  },
  async delete(resource) {
    return notImplemented(resource);
  },
  async deleteMany(resource) {
    return notImplemented(resource);
  },
};
