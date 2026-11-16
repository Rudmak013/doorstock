'use strict';

const CATEGORIES = ['raw', 'door', 'hardware'];

const CATEGORY_INFO = {
  raw: { label: 'Raw Materials', short: 'Raw', sellable: false },
  door: { label: 'Finished Doors', short: 'Doors', sellable: true },
  hardware: { label: 'Showroom Hardware', short: 'Hardware', sellable: true },
};

/**
 * Role based access control.
 *  view        categories the role can see
 *  stock       categories the role can move stock in / out / adjust
 *  sell        categories the role can put on a sales invoice
 *  manageItems categories the role can create / edit items in
 */
const ROLES = {
  admin: {
    label: 'Administrator',
    view: CATEGORIES,
    stock: CATEGORIES,
    sell: ['door', 'hardware'],
    manageItems: CATEGORIES,
    production: true,
    reports: true,
    users: true,
    voidSales: true,
    backup: true,
  },
  manager: {
    label: 'Manager',
    view: CATEGORIES,
    stock: CATEGORIES,
    sell: ['door', 'hardware'],
    manageItems: CATEGORIES,
    production: true,
    reports: true,
    users: false,
    voidSales: true,
    backup: true,
  },
  store: {
    label: 'Store / Warehouse',
    view: ['raw', 'door'],
    stock: ['raw', 'door'],
    sell: [],
    manageItems: ['raw', 'door'],
    production: true,
    reports: true,
    users: false,
    voidSales: false,
    backup: false,
  },
  sales: {
    label: 'Showroom / Sales',
    view: ['door', 'hardware'],
    stock: ['hardware'],
    sell: ['door', 'hardware'],
    manageItems: ['hardware'],
    production: false,
    reports: true,
    users: false,
    voidSales: false,
    backup: false,
  },
};

function permsFor(role) {
  return ROLES[role] || null;
}

function can(user, action, category) {
  const p = permsFor(user && user.role);
  if (!p) return false;
  const v = p[action];
  if (Array.isArray(v)) return category ? v.includes(category) : v.length > 0;
  return Boolean(v);
}

module.exports = { CATEGORIES, CATEGORY_INFO, ROLES, permsFor, can };
