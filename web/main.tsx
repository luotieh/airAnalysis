import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import * as echarts from 'echarts/core';
import {LineChart, BarChart} from 'echarts/charts';
import {GridComponent, LegendComponent, TooltipComponent} from 'echarts/components';
import {CanvasRenderer} from 'echarts/renderers';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

echarts.use([LineChart, BarChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer]);
maplibregl.setWorkerUrl(workerUrl);
maplibregl.setWorkerCount(1);

const metrics = ['PM2.5','PM10','SO2','NO2','CO','O3'];
const names = {'PM2.5':'PM₂.₅',PM10:'PM₁₀',SO2:'SO₂',NO2:'NO₂',CO:'CO',O3:'O₃'};
const axes = {'PM2.5':[35,60,115,150],PM10:[50,120,250,350],SO2:[150,500,650,800],NO2:[100,200,700,1200],CO:[5,10,35,60],O3:[160,200,300,400]};
const ramp = ['#3bf0df','#a9e66e','#ffd06e','#ff9861','#ff7090'];
const seriesColors = ['#5eeade','#82adff','#d3a0fa','#ffc978'];
const models = {lightgbm:'LightGBM',persistence:'持续性',seasonal:'前一天同小时'};
const pages = [['⌘','综合概览'],['◎','时空分析'],['▥','历史分析'],['↗','预测分析'],['◈','模型评估'],['⚙','数据管理']];
const fmt = (n) => n == null ? '—' : Number(n).toLocaleString('zh-CN',{maximumFractionDigits:2});
const local = (t) => t?.slice(0,16).replace('T',' ') || '—';
const dateInput = (t) => t?.slice(0,16) || '';
const offset = (t,h) => new Date(Date.parse(t.slice(0,13)+':00:00Z')+h*3600000).toISOString().slice(0,16);
const params = (p) => new URLSearchParams(Object.entries(p).filter(([,v])=>v!==''&&v!=null).map(([k,v])=>[k,String(v)])).toString();
const url = (route,p={})=>'/api/v1/'+route+'?'+params(p);
const paint = (v,m)=>v==null?'#8295ad':ramp[axes[m].filter(t=>v>=t).length];

function useData(path, revision=0) {
  const [state, setState] = useState({data:null,error:'',loading:false});
  useEffect(()=>{
    if(!path){setState({data:null,error:'',loading:false});return;}
    const abort = new AbortController();
    setState({data:null,error:'',loading:true});
    fetch(path,{signal:abort.signal}).then(async r=>{
      const payload = await r.json();
      if(!r.ok) throw new Error(typeof payload.detail==='string'?payload.detail:'请求失败 ('+r.status+')');
      return payload;
    }).then(data=>{if(!abort.signal.aborted)setState({data,error:'',loading:false});})
      .catch(e=>{if(!abort.signal.aborted)setState({data:null,error:e.message,loading:false});});
    return ()=>abort.abort();
  },[path,revision]);
  return state;
}
function Notice({state}) {
  return state.error ? <div className="notice" role="status">{state.error}</div> : state.loading ? <div className="muted loading" role="status">正在读取数据…</div> : null;
}
function Chart({option,label,height=235}) {
  const el=useRef(null), engine=useRef(null);
  useEffect(()=>{
    engine.current=echarts.init(el.current);
    const ro=new ResizeObserver(()=>engine.current?.resize());
    ro.observe(el.current);
    return()=>{ro.disconnect();engine.current?.dispose();};
  },[]);
  useEffect(()=>{engine.current?.setOption(option,{notMerge:true});},[option]);
  return <div ref={el} className="chart" style={{height}} role="img" aria-label={label}/>;
}
function line(x,series,unit='', type='line'){
  const labels = '#a4bbd3';
  return {
    color:seriesColors,
    tooltip:{trigger:'axis',confine:true,backgroundColor:'#101f34',borderColor:'#365778',
      textStyle:{color:'#e7f3ff'},axisPointer:{lineStyle:{color:'#648bad'}}},
    legend:{bottom:4,textStyle:{color:labels}},
    grid:{left:59,right:22,top:35,bottom:57},
    xAxis:{type:'category',data:x,boundaryGap:type!=='line',axisLabel:{color:labels,hideOverlap:true},
      axisLine:{lineStyle:{color:'#34516c'}}},
    yAxis:{type:'value',name:unit,nameTextStyle:{color:labels},splitLine:{lineStyle:{color:'#263a52',type:'dashed'}},axisLabel:{color:labels}},
    series:series.map((s,i)=>{
      const color=s.color||seriesColors[i%seriesColors.length];
      return {type,data:s.values,name:s.name,showSymbol:false,connectNulls:false,
        lineStyle:{color,width:2.2,type:s.dashed?'dashed':'solid',shadowColor:color+'66',shadowBlur:7},
        itemStyle:{color,borderRadius:type==='bar'?[4,4,0,0]:0},barMaxWidth:32,
        ...(s.area?{areaStyle:{color:new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:color+'50'},{offset:1,color:color+'06'}])}}:{})};
    })
  };
}
const fc=(features=[])=>({type:'FeatureCollection',features});
const mapBounds = [[115.40,39.44],[117.51,41.07]];
const graticule = fc([
  ...Array.from({length:11},(_,i)=>[[115.4+i*.2,39.35],[115.4+i*.2,41.15]]),
  ...Array.from({length:9},(_,i)=>[[115.3,39.4+i*.2],[117.6,39.4+i*.2]])
].map(coordinates=>({type:'Feature',properties:{},geometry:{type:'LineString',coordinates}})));
let geoPromise;
function BeijingMap({points,selected,onStation,cells,metric}) {
  const el=useRef(null), map=useRef(null), handler=useRef(onStation);
  const [ready,setReady]=useState(false),[error,setError]=useState(false);
  const focused=points.find(point=>point.id===selected);
  handler.current=onStation;
  useEffect(()=>{
    let active=true, observer;
    try{
      const m=new maplibregl.Map({container:el.current,style:{version:8,sources:{grid:{type:'geojson',data:graticule}},layers:[{id:'grid',type:'line',source:'grid',paint:{'line-color':'#4e7198','line-opacity':.30,'line-dasharray':[2,4]}}]},
        center:[116.43,40.24],zoom:7.1,minZoom:5,maxZoom:13,attributionControl:false,scrollZoom:false,maxBounds:[[113,37],[120,43]]});
      map.current=m; m.once('error',()=>{if(active&&!m.isStyleLoaded())setError(true);});
      m.addControl(new maplibregl.NavigationControl({showCompass:false}),'top-right');
      m.addControl(new maplibregl.ScaleControl({unit:'metric',maxWidth:95}),'bottom-right');
      observer=new ResizeObserver(()=>m.resize()); observer.observe(el.current);
      m.on('load',async()=>{
        try{
          geoPromise ||= fetch(url('boundary')).then(r=>{if(!r.ok)throw Error();return r.json();}).catch(e=>{geoPromise=null;throw e;});
          const geo=await geoPromise;
          if(!active)return;
          m.addSource('beijing',{type:'geojson',data:geo});
          m.addLayer({id:'district',type:'fill',source:'beijing',paint:{'fill-color':'#183150','fill-opacity':.75}});
          m.addSource('surface',{type:'geojson',data:fc()});
          m.addLayer({id:'surface-fill',type:'fill',source:'surface',paint:{'fill-color':['get','color'],'fill-opacity':.49}});
          m.addLayer({id:'outline-glow',type:'line',source:'beijing',paint:{'line-color':'#57baff','line-width':5,'line-opacity':.28,'line-blur':3}});
          m.addLayer({id:'outline',type:'line',source:'beijing',paint:{'line-color':'#77b9e8','line-opacity':.66,'line-width':1}});
          m.addSource('stations',{type:'geojson',data:fc()});
          m.addLayer({id:'station-halo',type:'circle',source:'stations',paint:{
            'circle-color':['get','color'],'circle-radius':['case',['get','active'],26,15],
            'circle-opacity':['case',['get','active'],.36,.24],'circle-blur':.85}});
          m.addLayer({id:'station-ring',type:'circle',source:'stations',filter:['==',['get','active'],true],paint:{
            'circle-radius':15,'circle-color':'transparent','circle-stroke-color':['get','color'],'circle-stroke-width':1.4,'circle-stroke-opacity':.82}});
          m.addLayer({id:'dots',type:'circle',source:'stations',paint:{'circle-color':['get','color'],
            'circle-radius':['case',['get','active'],7.5,5.5],'circle-stroke-width':['case',['get','active'],2,1.25],
            'circle-stroke-color':['case',['get','active'],'#e6fffc','#0a2037']}});
          m.on('click','dots',e=>{const p=e.features?.[0]?.properties;if(p?.id)handler.current(p.id);});
          m.on('mouseenter','dots',()=>m.getCanvas().style.cursor='pointer');
          m.on('mouseleave','dots',()=>m.getCanvas().style.cursor='');
          m.fitBounds(mapBounds,{padding:{top:24,bottom:28,left:24,right:24},duration:0});
          setError(false); setReady(true);
        } catch {if(active)setError(true);}
      });
    }catch{setError(true);}
    return()=>{active=false;observer?.disconnect();map.current?.remove();map.current=null;};
  },[]);
  useEffect(()=>{
    if(!ready)return;
    map.current?.getSource('stations')?.setData(fc(points.map(p=>({type:'Feature',geometry:{type:'Point',coordinates:[p.lon,p.lat]},
      properties:{id:p.id,active:p.id===selected,color:paint(p.value,metric)}}))));
    const d=(cells?.grid_size||0)/2;
    map.current?.getSource('surface')?.setData(fc((cells?.cells||[]).map(([x,y,v])=>({type:'Feature',
      geometry:{type:'Polygon',coordinates:[[[x-d,y-d],[x+d,y-d],[x+d,y+d],[x-d,y+d],[x-d,y-d]]]},
      properties:{color:paint(v,metric)}}))));
  },[ready,points,selected,cells,metric]);
  return <div className="map-wrap"><div className="map" ref={el} aria-label="北京行政区与监测站点地图"/>
    {error&&<p className="map-error">地图暂不可用，可在站点列表查看数据。</p>}
    <span className="map-mark"><i aria-hidden="true"/>北京市 · 行政区边界</span>
    {focused&&<div className="map-coordinates"><strong>{focused.name}</strong><span>{focused.lat.toFixed(3)}° N / {focused.lon.toFixed(3)}° E</span></div>}
    <span className="attribution">边界 © 阿里云 DataV</span></div>;
}
function Card({title,side,children,className=''}) {
  return <section className={'card '+className}><div className="cardhead"><h2>{title}</h2>{side}</div>{children}</section>;
}
function Legend({metric,unit}) {
  const cuts=axes[metric];
  return <div className="legend"><strong>{names[metric]} · {unit}</strong>{ramp.map((c,i)=><span key={c}><i style={{background:c}}/>{i===0?'＜'+cuts[0]:i===4?'≥'+cuts[3]:cuts[i-1]+'–＜'+cuts[i]}</span>)}<span><i style={{background:'#a6b3bf'}}/>缺测</span></div>;
}
function MapPanel({pts,chosen,onSelect,field,setField,surface,metric,unit,forecast=false}) {
  return <Card title={forecast?'预测空间分布':'监测站点分布'} side={<label className="toggle"><input type="checkbox" checked={field} disabled={!setField} onChange={e=>setField(e.target.checked)}/>{forecast?'预测插值估计':'站点插值估计'}</label>}>
    <BeijingMap points={pts} selected={chosen} onStation={onSelect} cells={surface.data} metric={metric}/>
    <Legend metric={metric} unit={unit}/>{field&&<><Notice state={surface}/><p className="map-note muted">IDW · 30 km 内至少 3 个有效站点，覆盖不足处留空。</p></>}
  </Card>;
}
function Rank({pts,chosen,onSelect,unit,forecast=false}) {
  const selected=pts.find(p=>p.id===chosen);
  const [q,setQ]=useState('');
  const ordered=[...pts].filter(p=>(p.name+p.district+p.id).toLowerCase().includes(q.trim().toLowerCase())).sort((a,b)=>(b.value??-1)-(a.value??-1));
  return <Card title={forecast?'预测站点':'站点排行'} side={<span className="muted">{pts.length} 个站点</span>}>
    <div className="rank-details"><strong>{selected?.name||'未选择站点'}</strong><small>{selected?.district||'—'}</small>
      <div><b>{fmt(selected?.value)}</b> <span className="muted">{unit}</span></div>
      <small>{forecast?'PM₂.₅ 预测浓度':selected?.value==null?'当前小时缺测':'小时实测'}{selected?.aqi?.value!=null?' · 重算 AQI '+selected.aqi.value+' '+selected.aqi.category:''}</small></div>
    <input className="station-search" aria-label="搜索站点" placeholder="搜索站点或行政区" value={q} onChange={e=>setQ(e.target.value)}/>
    <div className="rank-list">{ordered.map((p,i)=><button className={p.id===chosen?'selected':''} key={p.id} onClick={()=>onSelect(p.id)}>
      <span className="rank-num">{i+1}</span><span>{p.name}<small>{p.district}</small></span><i style={{background:paint(p.value,forecast?'PM2.5':p.metric)}}/><b>{fmt(p.value)}</b></button>)}
      {!ordered.length&&<p className="muted">无匹配站点</p>}</div>
  </Card>;
}
function Overview({stations,status,metric,setMetric,district,setDistrict,chosen,onSelect,at,setAt,analysis=false,online=false,setOnline}) {
  const [otherDistrict,setOtherDistrict]=useState('');
  const [playing,setPlaying]=useState(false), [speed,setSpeed]=useState(1), [field,setField]=useState(false), [compare,setCompare]=useState([]);
  const bounds=status.history;
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{if(!online)return;const timer=setInterval(()=>setRefresh(x=>x+1),60000);return()=>clearInterval(timer);},[online]);
  const snap=useData(url('observations/latest',{metric,district,...(online?{mode:'online'}:{time:at})}),refresh);
  const slice=useData(!online&&at&&chosen?url('observations',{metric,station:[chosen,...compare.filter(x=>x!==chosen)].slice(0,4).join(','),district,start:offset(at,-23),end:at}):null);
  const surface=useData(field&&!online?url('spatial/field',{metric,district,time:at}):null);
  const comparisonA=useData(analysis&&!online&&at&&otherDistrict ? url('observations',{metric,district,start:offset(at,-23),end:at}):null);
  const comparisonB=useData(analysis&&!online&&at&&otherDistrict ? url('observations',{metric,district:otherDistrict,start:offset(at,-23),end:at}):null);
  const districtSeries=(r)=>r.times.map((_,i)=>{
    const good=r.series.map(s=>s.values[i]).filter(v=>v!=null);
    return good.length?good.reduce((sum,v)=>sum+v,0)/good.length:null;
  });
  const start=bounds?.start?.slice(0,16),end=bounds?.end?.slice(0,16);
  const sliderStart=at&&start?(offset(at,-47)<start?start:offset(at.slice(0,10)+'T00',-24)):start;
  const sliderEnd=at&&end?(offset(sliderStart,71)>end?end:offset(sliderStart,71)):end;
  const hourDiff=(a,b)=>Math.round((Date.parse(b+'Z')-Date.parse(a+'Z'))/3600000);
  const maxHour=sliderStart&&sliderEnd?hourDiff(sliderStart,sliderEnd):0;
  useEffect(()=>{
    if(!playing||!end)return;
    const tick=setInterval(()=>setAt(prev=>prev>=end?start:offset(prev,1)),1000/speed);
    return()=>clearInterval(tick);
  },[playing,end,start,speed,setAt]);
  const pts=(snap.data?.stations||[]).map(p=>({...stations.find(s=>s.id===p.id),...p,metric}));
  const valid=pts.filter(p=>p.value!=null);
  const u=metric==='CO'?'mg/m³':'μg/m³';
  const avg=valid.length?valid.reduce((a,b)=>a+b.value,0)/valid.length:null;
  const dominant=valid.length?[...valid].sort((a,b)=>b.value-a.value)[0]:null;
  const filtered=stations.filter(s=>!district||s.district===district);
  return <>
    <div className="toolbar"><label>数据模式<select value={online?'online':'historical'} onChange={e=>{setPlaying(false);setField(false);setOnline(e.target.value==='online');}}>
      <option value="historical">历史研究</option><option value="online">在线观测</option></select></label>
      <label>污染物<select value={metric} onChange={e=>setMetric(e.target.value)}>{metrics.map(m=><option key={m} value={m}>{names[m]}</option>)}</select></label>
      <label>行政区<select value={district} onChange={e=>setDistrict(e.target.value)}><option value="">全市已接入站点</option>{[...new Set(stations.map(s=>s.district))].map(s=><option key={s}>{s}</option>)}</select></label>
      {!online&&<label>观测时间<input type="datetime-local" min={start} max={end} value={at} onChange={e=>{if(e.target.value&&e.target.validity.valid){setPlaying(false);setAt(e.target.value);}}}/></label>}
      {!online&&at&&<a className="btn secondary download" href={url('exports',{metric,district,start:offset(at,-23),end:at})}>↓ 导出 CSV</a>}</div>
    <Notice state={snap}/>
    <div className="kpis">
      <Kpi title="已接入站点均值" value={fmt(avg)} unit={u} note={names[metric]+' 小时浓度'} icon="◉"/>
      <Kpi title="最高站点浓度" value={fmt(dominant?.value)} unit={u} note={dominant?.name||'无有效值'} icon="↗"/>
      <Kpi title="有效观测站点" value={valid.length} unit={'/ '+filtered.length} note={'缺测 '+(filtered.length-valid.length)+' 站'} icon="◎"/>
      <Kpi title={online?'数据状态':'数据时间'} value={online?(snap.data?.state==='stale'?'数据延迟':snap.data?'已更新':'未接入'):local(snap.data?.time).slice(5)} note={online?local(snap.data?.time):'北京时间 · UTC+8'} icon="◷"/>
    </div>
    <div className="map-grid"><MapPanel pts={pts} chosen={chosen} onSelect={onSelect} field={field} setField={online?null:setField} surface={surface} metric={metric} unit={u}/>
      <Rank pts={pts} chosen={chosen} onSelect={onSelect} unit={u}/></div>
    {!online&&<Card title="小时回放" side={<span className="muted">步长 1 小时</span>}><div className="replay">
      <button className="btn primary" disabled={!at} onClick={()=>setPlaying(!playing)}>{playing?'Ⅱ 暂停':'▶ 播放'}</button>
      <button className="btn secondary" aria-label="前一小时" disabled={!at||at<=start} onClick={()=>setAt(offset(at,-1))}>‹</button>
      <input aria-label="小时回放进度" type="range" min="0" max={maxHour} value={at&&sliderStart?hourDiff(sliderStart,at):0} disabled={!at} onChange={e=>{setPlaying(false);setAt(offset(sliderStart,Number(e.target.value)));}}/>
      <button className="btn secondary" aria-label="后一小时" disabled={!at||at>=end} onClick={()=>setAt(offset(at,1))}>›</button>
      <select aria-label="回放速度" value={speed} onChange={e=>setSpeed(+e.target.value)}><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select>
    </div></Card>}
    {!online&&<Card title={analysis?'站点小时趋势对比':'近 24 小时趋势'} side={<span className="muted">{names[metric]} · {u}</span>}>
      {analysis&&<div className="comparisons">对比站点（含主站最多 4 个）{filtered.filter(s=>s.id!==chosen).map(s=><label key={s.id}><input type="checkbox" checked={compare.includes(s.id)} disabled={!compare.includes(s.id)&&compare.length>=3} onChange={e=>setCompare(e.target.checked?[...compare,s.id]:compare.filter(c=>c!==s.id))}/>{s.name}</label>)}</div>}
      <Notice state={slice}/>{slice.data&&<Chart label="近 24 小时站点浓度折线图" option={line(slice.data.times.map(t=>t.slice(11,16)),slice.data.series.map((s,i)=>({name:stations.find(x=>x.id===s.id)?.name,values:s.values,area:i===0})),u)}/>}
    </Card>}
    {analysis&&!online&&<Card title="行政区浓度对比" side={<select aria-label="对比行政区" value={otherDistrict} onChange={e=>setOtherDistrict(e.target.value)}><option value="">选择对比区</option>{[...new Set(stations.map(s=>s.district))].filter(d=>d!==district).map(d=><option key={d}>{d}</option>)}</select>}>
      <p className="padded muted">按各小时有效站点计算算术均值，覆盖范围随站点分布变化。</p>
      <Notice state={comparisonA}/><Notice state={comparisonB}/>
      {comparisonA.data&&comparisonB.data&&<Chart label="近 24 小时区域浓度对比" option={line(comparisonA.data.times.map(t=>t.slice(11,16)),[{name:district||'全市已接入站点',values:districtSeries(comparisonA.data)},{name:otherDistrict,values:districtSeries(comparisonB.data)}],u)}/>}
    </Card>}
  </>;
}
function Kpi({title,value,unit,note,icon}) {
  return <div className="card kpi"><div className="kpi-top"><span>{title}</span><i>{icon}</i></div><strong>{value}</strong> {unit&&<small>{unit}</small>}<div className="kpi-note">{note}</div></div>;
}
function History({stations,status,metric,setMetric,district,setDistrict,chosen,onSelect}) {
  const [grain,setGrain]=useState('day'),[start,setStart]=useState(status.history?.end?offset(status.history.end,-29*24).slice(0,10):''),[end,setEnd]=useState(status.history?.end?.slice(0,10)||'');
  const filter={start:start&&start+'T00:00',end:end&&end+'T23:00',metric,district,station:chosen};
  const result=useData(start&&end?url('statistics',{...filter,grain}):null);
  const unit=result.data?.unit||'';
  const rows=result.data?.rows||[];
  const shortExport=start&&end&&Date.parse(end)-Date.parse(start)<31*86400000;
  return <>
    <div className="toolbar"><label>开始日期<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label>
      <label>结束日期<input type="date" value={end} onChange={e=>setEnd(e.target.value)}/></label>
      <label>污染物<select value={metric} onChange={e=>setMetric(e.target.value)}>{metrics.map(m=><option key={m} value={m}>{names[m]}</option>)}</select></label>
      <label>行政区<select value={district} onChange={e=>setDistrict(e.target.value)}><option value="">全市</option>{[...new Set(stations.map(s=>s.district))].map(s=><option key={s}>{s}</option>)}</select></label>
      <label>监测站点<select value={chosen} onChange={e=>onSelect(e.target.value)}>{stations.filter(s=>!district||s.district===district).map(s=><option value={s.id} key={s.id}>{s.name}</option>)}</select></label>
      {shortExport&&<a className="btn secondary download" href={url('exports',filter)}>↓ 导出小时 CSV</a>}</div>
    <Card title="历史浓度统计" side={<select aria-label="统计粒度" value={grain} onChange={e=>setGrain(e.target.value)}><option value="day">日均</option><option value="month">月均</option><option value="hour">小时分布</option></select>}>
      <Notice state={result}/>{!!rows.length&&<Chart label="历史浓度统计图" option={line(rows.map(r=>r.period),[{name:names[metric],values:rows.map(r=>r.value),area:grain==='day'}],unit,grain==='day'?'line':'bar')}/>}
      {result.data&&!rows.length&&<p className="notice">所选时段内无数据。</p>}</Card>
    {grain==='day'&&!!rows.length&&<Card title="日历热力图" side={<span className="muted">按周一至周日排列</span>}>
      <div className="calendar">{['一','二','三','四','五','六','日'].map(d=><small key={d}>{d}</small>)}{Array.from({length:(new Date(rows[0].period+'T00:00Z').getUTCDay()+6)%7},(_,i)=><span key={'empty'+i}/>)}
      {rows.map(r=><div key={r.period} title={r.period+' '+fmt(r.value)+' '+unit+' · 有效率 '+fmt(r.coverage*100)+'%'} style={{background:paint(r.value,metric)+'38'}}><span>{r.period.slice(5)}</span><strong>{fmt(r.value)}</strong></div>)}</div><Legend metric={metric} unit={unit}/></Card>}
    {!!rows.length&&<Card title="统计明细" side={<span className="muted">有效率达到 75% 时展示统计值</span>}><Table headers={['时段','浓度（'+unit+'）','有效样本','有效率']} rows={rows.map(r=>[r.period,fmt(r.value),r.valid+' / '+r.expected,fmt(r.coverage*100)+'%'])}/></Card>}
  </>;
}
function Forecast({stations,status,chosen,onSelect,district,setDistrict}) {
  const [mode,setMode]=useState('historical');
  const latest=status.history?.end?offset(status.history.end,-24):'';
  const [issue,setIssue]=useState(latest),[step,setStep]=useState(6),[field,setField]=useState(false);
  const result=useData(url('forecasts',{issued_at:mode==='historical'?issue:null,district,mode}));
  const map=useData(field&&issue&&mode==='historical'?url('spatial/field',{issued_at:issue,step,district}):null);
  const r=result.data;
  const row=r?.records?.find(s=>s.id===chosen);
  const pts=(r?.records||[]).map(s=>({...stations.find(x=>x.id===s.id),value:s.values[step-1],metric:'PM2.5'}));
  const times=[...(row?.history_times||[]),...(r?.targets||[])];
  const before=row?.history?.length||0;
  const table=r?.targets?.map((t,i)=>[i+1,local(t),fmt(row?.values?.[i]),fmt(row?.actual?.[i])])||[];
  return <>
    <div className="toolbar"><label>预测模式<select value={mode} onChange={e=>{setField(false);setMode(e.target.value);}}><option value="historical">历史回测</option><option value="online">在线预测</option><option value="external">CAMS 参考</option></select></label>
      {mode==='historical'&&<label>历史发布时刻<input type="datetime-local" min="2016-07-01T00:00" max={latest} value={issue} onChange={e=>{if(e.target.value&&e.target.validity.valid)setIssue(e.target.value);}}/></label>}
      <label>行政区<select value={district} onChange={e=>setDistrict(e.target.value)}><option value="">全市</option>{[...new Set(stations.map(s=>s.district))].map(s=><option key={s}>{s}</option>)}</select></label>
      <label>站点<select value={chosen} onChange={e=>onSelect(e.target.value)}>{stations.filter(s=>!district||district===s.district).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      {mode==='historical'&&r&&<a className="btn secondary download" href={url('exports',{mode:'backtest',district,issued_at:r.issued_at,station:chosen})}>↓ 导出预测 CSV</a>}</div>
    <Notice state={result}/>
    {r&&<>{r.state==='stale'&&<p className="notice">数据延迟，以下为最近一次可用预测。</p>}<div className="kpis">
      <Kpi title={mode==='external'?'模式数据获取时间':'预测发布时间'} value={local(r.issued_at||r.fetched_at).slice(5)} note={mode==='historical'?'历史回测 · 北京时间':'北京时间'} icon="◷"/>
      <Kpi title="选中步长" value={step} unit="小时" note={local(r.targets?.[step-1])} icon="↗"/>
      <Kpi title="该站点预测浓度" value={fmt(row?.values?.[step-1])} unit="μg/m³" note={stations.find(s=>s.id===chosen)?.name} icon="◉"/>
      <Kpi title="预测模型" value={models[r.model]||r.model} note={r.model_version} icon="◈"/></div>
      <Card title="PM₂.₅ 预测曲线" side={<span className="muted">{mode==='external'?'Open-Meteo / Copernicus CAMS Global':('数据截止时间 '+local(r.data_cutoff))}</span>}>
        {row&&<Chart label="PM2.5 历史实测和预测对照" option={line(times.map(t=>t.slice(5,16).replace('T',' ')),[
          {name:'历史实测',values:[...row.history,...Array(24).fill(null)],area:true},
          {name:'PM₂.₅ 预测',values:[...Array(Math.max(0,before-1)).fill(null),...(before?[row.history.at(-1)]:[]),...row.values],dashed:true},
          ...(r.interval_nominal&&row.interval?[{name:fmt(r.interval_nominal*100)+'% 区间上界',values:[...Array(before).fill(null),...row.interval.map(x=>x?.[1]??null)],dashed:true,color:'#8497bf'},{name:'区间下界',values:[...Array(before).fill(null),...row.interval.map(x=>x?.[0]??null)],dashed:true,color:'#8497bf'}]:[]),
          ...(row.actual?[{name:'事后实测',values:[...Array(before).fill(null),...row.actual]}]:[])],'μg/m³')}/>}</Card>
      <Card title="预测时刻" side={<span className="muted">{local(r.targets?.[step-1])}</span>}><div className="replay"><b>+{step} 小时</b><input type="range" min="1" max="24" aria-label="预测步长" value={step} onChange={e=>setStep(+e.target.value)}/><span>+24 小时</span></div></Card>
      <div className="map-grid"><MapPanel pts={pts} chosen={chosen} onSelect={onSelect} field={field} setField={mode==='historical'?setField:null} surface={map} metric="PM2.5" unit="μg/m³" forecast/><Rank pts={pts} chosen={chosen} onSelect={onSelect} unit="μg/m³" forecast/></div>
      {row&&<Card title="逐小时预测明细"><Table headers={['步长（h）','目标时间','预测浓度','事后实测']} rows={table}/></Card>}</>}
  </>;
}
function Table({headers,rows}) {
  return <div className="table-wrap"><table><thead><tr>{headers.map(x=><th key={x} scope="col">{x}</th>)}</tr></thead><tbody>
    {rows.map((r,i)=><tr key={i}>{r.map((v,j)=><td key={j}>{v}</td>)}</tr>)}</tbody></table></div>;
}
function Evaluation({stations}) {
  const state=useData(url('models/metrics'));
  const [errorMetric,setErrorMetric]=useState('mae');
  const r=state.data;
  const ids=Object.keys(models);
  const metricLabel=errorMetric.toUpperCase();
  return <><Notice state={state}/>{r&&<>
    <div className="kpis">
      <Kpi title="24 小时 MAE" value={fmt(r.lead[24].lightgbm.mae)} unit="μg/m³" note="LightGBM" icon="↗"/>
      <Kpi title="相对较优基线下降" value={fmt(r.gain24*100)+'%'} note={'基线 · '+models[r.baseline]} icon="↓"/>
      <Kpi title="独立测试样本" value={fmt(r.overall.lightgbm.n)} note="各模型使用相同有效样本" icon="◎"/>
      <Kpi title="当前回测模型" value={models[r.selected]} note={r.version} icon="◈"/></div>
    <Card title="不同预测步长的误差" side={<select aria-label="误差指标" value={errorMetric} onChange={e=>setErrorMetric(e.target.value)}><option value="mae">MAE</option><option value="rmse">RMSE</option></select>}>
      <Chart label="LightGBM 与两种基线误差对比" option={line(Object.keys(r.lead).map(h=>'+'+h+'h'),ids.map(m=>({name:models[m],values:Object.values(r.lead).map(x=>x[m]?.[errorMetric])})),metricLabel+'（μg/m³）')}/>
      <Table headers={['步长',...ids.map(m=>models[m]+' '+metricLabel),'有效样本']} rows={[1,6,12,24].map(h=>['+'+h+'h',...ids.map(m=>fmt(r.lead[h][m]?.[errorMetric])),fmt(r.lead[h].lightgbm?.n)])}/></Card>
    <div className="split"><Card title="分站点误差"><Table headers={['站点',...ids.map(m=>models[m])]} rows={Object.entries(r.stations).map(([id,values])=>[stations.find(s=>s.id===id)?.name||id,...ids.map(m=>fmt(values[m]?.[errorMetric]))])}/></Card>
    <Card title="分浓度误差"><Table headers={['实际浓度',...ids.map(m=>models[m])]} rows={Object.entries(r.bands).map(([band,values])=>[band,...ids.map(m=>fmt(values[m]?.[errorMetric]))])}/></Card></div>
    {r.interval&&<Card title="预测区间覆盖率" side={<span className="muted">验证集校准 · 名义覆盖率 80%</span>}><Table headers={['步长','独立测试覆盖率','有效样本','区间半宽（μg/m³）']} rows={[1,6,12,24].map(h=>['+'+h+'h',fmt(r.interval.lead[h]?.coverage*100)+'%',fmt(r.interval.lead[h]?.n),fmt(r.interval.lead[h]?.half_width)])}/></Card>}
    <Card title="数据切分与实验口径"><dl className="details">{[['训练',r.train],['验证',r.validation],['独立测试',r.test]].map(([label,d])=><React.Fragment key={label}><dt>{label}</dt><dd>{local(d[0])} 至 {local(d[1])}</dd></React.Fragment>)}</dl>
      <p className="padded muted">采用时间切分。预测特征使用发布时已知的监测和气象观测。评估每 6 小时抽取一个发布时刻。</p></Card></>}</>;
}
function Management({status,onRefresh}) {
  const [token,setToken]=useState(''),[file,setFile]=useState(null),[jobs,setJobs]=useState([]),[msg,setMsg]=useState(''),[busy,setBusy]=useState(false);
  const q=status.history;
  const call=async(method,route,body?)=>{
    const r=await fetch(url('admin/'+route),{method,body,headers:{Authorization:'Bearer '+token}});
    const data=await r.json();
    if(!r.ok)throw Error(typeof data.detail==='string'?data.detail:'任务请求失败');
    return data;
  };
  const run=async(mode)=>{
    setBusy(true);setMsg('');
    try{
      if(mode==='import'){const form=new FormData();form.append('file',file);await call('POST','imports',form);}
      if(mode==='training')await call('POST','training-jobs');
      setJobs(await call('GET','jobs'));onRefresh();
    } catch(e){setMsg(e.message);}
    finally{setBusy(false);}
  };
  const active=jobs.some(j=>j.state==='running');
  useEffect(()=>{
    if(!active||!token)return;
    const timer=setTimeout(()=>run('refresh'),1800);
    return()=>clearTimeout(timer);
  },[jobs,active,token]);
  return <><div className="kpis"><Kpi title="历史记录" value={fmt(q?.rows)} note={q?.start?.slice(0,10)+' 至 '+q?.end?.slice(0,10)} icon="▥"/>
    <Kpi title="已接入站点" value={fmt(q?.stations)} note="历史观测" icon="◎"/>
    <Kpi title="PM₂.₅ 缺失率" value={q?fmt(q.missing['PM2.5']*100)+'%':'—'} note="数据质量" icon="◉"/>
    <Kpi title="在线采集" value={({unconfigured:'未配置',ready:'已更新',stale:'数据延迟',error:'采集失败'})[status.online?.state]||'待检查'} note={local(status.online?.time)} icon="◷"/></div>
    {q&&<Card title="导入质量报告"><Table headers={['检查项目','统计值']} rows={[['重复记录',q.duplicates],['非法时间',q.invalid_time],['负浓度值',q.negative_values],['PM₂.₅ 跳变标记',q.jump_flags_pm25],...Object.entries(q.missing).map(([k,v])=>[k+' 缺失率',fmt(Number(v)*100)+'%'])]}/></Card>}
    <Card title="管理员任务"><div className="toolbar adminbar"><label>管理员令牌<input type="password" value={token} onChange={e=>setToken(e.target.value)}/></label><label>UCI 格式数据<input type="file" accept=".csv,.zip" onChange={e=>setFile(e.target.files?.[0]||null)}/></label>
      <button className="btn primary" disabled={!token||!file||busy||active} onClick={()=>run('import')}>导入数据</button>
      <button className="btn secondary" disabled={!token||busy||active} onClick={()=>run('training')}>训练模型</button>
      <button className="btn secondary" disabled={!token||busy} onClick={()=>run('refresh')}>查看任务</button></div>
      {msg&&<p role="status" className="notice">{msg}</p>}
      <Table headers={['任务','提交时间','状态','结果']} rows={jobs.map(j=>[j.kind==='import'?'导入':'训练',new Date(j.time).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}),({running:'运行中',complete:'成功',failed:'失败'})[j.state]||j.state,j.error||(j.result?.rows?fmt(j.result.rows)+' 条记录':j.result?.version)||'—'])}/></Card></>;
}
function App() {
  const [page,setPage]=useState(0),[metric,setMetric]=useState('PM2.5'),[district,setDistrictRaw]=useState(''),[chosen,onSelect]=useState('Dongsi'),[at,setAt]=useState(''),[online,setOnline]=useState(false),[revision,setRevision]=useState(0);
  const stationState=useData(url('stations')),statusState=useData(url('data/status'),revision);
  const stations=stationState.data?.stations||[];
  const status=statusState.data||{};
  const descriptions=['查看监测站点的小时浓度与近期变化','按小时回放北京空气质量并比较监测站点','按时间范围查看污染物的变化与分布','查看站点未来 24 小时 PM₂.₅ 浓度及历史回测','比较模型与基线在独立测试集上的误差','查看数据质量、采集状态和模型任务'];
  useEffect(()=>{if(status.history?.end)setAt(last=>last||dateInput(offset(status.history.end,-5)));},[status.history?.end]);
  const setDistrict=(value)=>{
    setDistrictRaw(value);
    if(value&&!stations.some(s=>s.id===chosen&&s.district===value))onSelect(stations.find(s=>s.district===value)?.id||'');
  };
  const props={stations,status,metric,setMetric,district,setDistrict,chosen,onSelect};
  return <div className="layout">
    <aside className="sidebar"><a href="#" className="brand" onClick={e=>{e.preventDefault();setPage(0);}}><span className="brand-mark"><svg width="25" height="25" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2.5 8H16a2.5 2.5 0 1 0-2.5-2.5M2.5 12H20a2 2 0 1 1-2 2M2.5 16H12a2.5 2.5 0 1 1-2.5 2.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg></span><span><strong>北京空气质量</strong><small lang="en">BEIJING AIR MONITOR</small></span></a>
      <nav aria-label="主导航">{pages.map(([icon,label],i)=><button key={label} className={page===i?'active':''} aria-current={page===i?'page':undefined} onClick={()=>{setPage(i);window.scrollTo(0,0);}}><span aria-hidden="true">{icon}</span>{label}</button>)}</nav>
      <div className="sidebar-foot"><i/> 北京时间 UTC+8</div></aside>
    <main><div className="topline"><span>北京空气质量监测与预测系统</span><span className={page<2&&online?"mode mode-online":"mode"}><i/>{page<2&&online?'在线观测':page===3?'PM₂.₅ 预测':page===4?'独立测试':'历史研究'}</span></div>
      <div className="content"><header className="heading"><div><h1>{pages[page][1]}</h1><p>{descriptions[page]}</p></div><span className="period">{status.history?.start?.slice(0,4)}{status.history?'–'+status.history.end.slice(0,4)+' 历史数据':''}</span></header>
      <Notice state={statusState}/><Notice state={stationState}/>
      {page<2&&<Overview key={page} {...props} at={at} setAt={setAt} analysis={page===1} online={online} setOnline={setOnline}/>}
      {page===2&&status.history&&<History {...props}/>}
      {page===3&&<Forecast {...props}/>}
      {page===4&&<Evaluation stations={stations}/>}
      {page===5&&<Management status={status} onRefresh={()=>setRevision(r=>r+1)}/>}
      <footer>数据来源 · <a href="https://doi.org/10.24432/C5RK5G">UCI Beijing Multi-Site Air Quality（CC BY 4.0）</a>  ·  AQI 按 HJ 633—2026 重算</footer></div></main>
  </div>;
}
createRoot(document.getElementById('root')).render(<App/>);
