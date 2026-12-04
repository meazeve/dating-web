window.SCREENS = [];
const paths = {
  back:['M15 5l-7 7 7 7'], 'chevron-left':['M15 5l-7 7 7 7'],
  right:['M9 5l7 7-7 7'], 'chevron-right':['M9 5l7 7-7 7'],
  heart:['M20.4 4.8a5.5 5.5 0 0 0-7.8 0L12 5.4l-.6-.6a5.5 5.5 0 0 0-7.8 7.8L12 21l8.4-8.4a5.5 5.5 0 0 0 0-7.8Z'],
  calendar:['M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z','M8 3v4M16 3v4M3 11h18'],
  message:['M7 4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-7l-6 3V8a4 4 0 0 1 3-4Z','M8 9h8M8 13h5'],
  person:['M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z','M5 21v-2a7 7 0 0 1 14 0v2'],
  clock:['M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z','M12 7v5l3 2'],
  location:['M20 10c0 6-8 11-8 11S4 16 4 10a8 8 0 1 1 16 0Z','M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z'],
  image:['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z','M7 8h.01M3 17l6-6 5 5 3-3 4 4'],
  chat:['M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3V7a3 3 0 0 1 2-3Z','M8 9h9M8 13h6'],
  plus:['M12 5v14M5 12h14'], close:['M6 6l12 12M18 6 6 18'],check:['M5 12l4 4L19 6'],
  shield:['M12 3l8 3v6c0 4.5-4.3 7.8-8 9-3.7-1.2-8-4.5-8-9V6l8-3Z','M9 12l2 2 4-4'],
  logout:['M9 4H5v16h4','M13 8l4 4-4 4M8 12h12'],
  down:['M6 9l6 6 6-6'], edit:['M15 5l4 4M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15l-1 5Z']
};
window.D = {
  icon(name, size=22){
    if(['male','female','gender-male','gender-female'].includes(name))return `<span class="gender" style="font-size:${size}px">${name.includes('female')?'♀︎':'♂︎'}</span>`;
    return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${(paths[name]||paths.person).map(p=>`<path d="${p}"/>`).join('')}</svg>`;
  },
  button(text,to,kind='primary'){return `<button class="btn btn-${kind}" ${to?`data-go="${to}"`:''}>${text}</button>`;},
  link(text,to){return `<button class="text-link" data-go="${to}">${text}</button>`;},
  head(title,sub=''){return `<div class="page-intro"><h1 class="page-title">${title}</h1>${sub?`<p class="muted intro-sub">${sub}</p>`:''}</div>`;},
  avatar(key='yichen'){return `<img class="avatar" src="assets/${key}.png" alt="${key==='zhixia'?'知夏':'人物'}的示例照片">`;}
};
