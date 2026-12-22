import type { BadgeTone, FieldSpec } from '@forma-ai/ui';

export const statuses = [
  { value: 'lead', label: '潜在客户', tone: 'secondary' },
  { value: 'active', label: '已成交', tone: 'success' },
  { value: 'paused', label: '暂停跟进', tone: 'warning' },
  { value: 'churned', label: '已流失', tone: 'destructive' },
] as const satisfies readonly { value: string; label: string; tone: BadgeTone }[];

export interface Customer {
  id: string;
  name: string;
  phone: string;
  company: string;
  status: typeof statuses[number];
  createdAt: number;
}

export const filters: FieldSpec[] = [
  { field: 'keyword', label: '姓名或公司', widget: 'input', placeholder: '搜索客户姓名或公司' },
  { field: 'phone', label: '手机号', widget: 'input', placeholder: '搜索手机号' },
];

export const fields: FieldSpec[] = [
  { field: 'name', label: '客户姓名', widget: 'input', placeholder: '请输入姓名', required: true },
  { field: 'phone', label: '手机号', widget: 'phone_mask', placeholder: '请输入 11 位手机号', required: true },
  { field: 'company', label: '所属公司', widget: 'input', placeholder: '请输入公司名称', colSpan: 2 },
  { field: 'status', label: '客户状态', widget: 'select', options: statuses, required: true, colSpan: 2 },
];

// Local fixtures only. No BFF session or backend writes in the component preview.
const examples: [string, string, Customer['status']['value']][] = [
  ['陈思远', '杭州云栖科技有限公司', 'active'],
  ['林晓彤', '上海初见设计工作室', 'lead'],
  ['张明轩', '北京知行教育科技有限公司', 'lead'],
  ['周雨晴', '深圳远航供应链有限公司', 'paused'],
  ['王泽宇', '南京青禾文化传媒有限公司', 'active'],
  ['苏瑾', '广州星澜网络科技有限公司', 'churned'],
  ['赵子昂', '成都墨白建筑设计事务所', 'lead'],
  ['李佳宁', '苏州蓝海智能装备有限公司', 'active'],
  ['孙悦', '厦门和光品牌策划有限公司', 'paused'],
  ['徐文博', '武汉启明数据服务有限公司', 'active'],
  ['许以安', '深圳小树科技有限公司', 'lead'],
  ['马可', '长沙远景环境工程有限公司', 'active'],
  ['贺子墨', '合肥南山食品有限公司', 'paused'],
  ['方玲', '上海集序家居有限公司', 'lead'],
  ['郑逸飞', '武汉行云科技有限公司', 'active'],
  ['何熙', '宁波一木家具有限公司', 'lead'],
  ['宋雪', '杭州流光影业有限公司', 'churned'],
  ['孟初', '北京天成设备有限公司', 'active'],
  ['刘洋', '天津海蓝贸易有限公司', 'lead'],
  ['顾晨', '杭州长风物联有限公司', 'active'],
  ['杨嘉禾', '大连山海旅游有限公司', 'paused'],
  ['吴一帆', '重庆正则设计有限公司', 'lead'],
  ['江欣', '广州听雨书店', 'active'],
  ['秦远', '西安重明电气有限公司', 'lead'],
];

export const customers: Customer[] = examples.map(([name, company, code], index) => ({
  id: String(index), name, company,
  phone: ['138', '186', '159', '135', '177'][index % 5] + '0000' + (1000 + (26 + index * 1357) % 9000),
  status: statuses.find(item => item.value === code)!,
  createdAt: new Date(2026, 11, 21 - Math.floor(index / 3), 16 - (index % 3) * 3, (32 + index * 11) % 60).getTime(),
}));
