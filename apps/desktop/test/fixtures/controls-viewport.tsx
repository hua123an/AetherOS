import { createRoot } from "react-dom/client";
import { ProjectsSurface } from "../../web/components/surfaces/panels/projects-surface";
import "../../web/styles.css";
document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") ?? "dark";
const noop = () => {};
createRoot(document.getElementById("root")!).render(<div style={{height: "100vh", overflow: "auto", background: "var(--bg)", color: "var(--text)"}}>
 <div style={{padding: 24}}>
  <label className="superagent-profile-picker">Worker Profile<select><option>编码实施</option><option>只读审查</option></select></label>
  <div className="settings-row"><label htmlFor="permission">Pi 执行权限</label><select id="permission"><option>bypass · 本机文件访问</option><option>限定当前工作区</option></select></div>
  <div className="settings-policy-grid"><button className="settings-preset-card active" style={{padding: 14, textAlign: "left", borderRadius: 8, border: "1px solid var(--border)"}}><strong>按风险确认 · 默认</strong><p>项目内操作直接执行。</p></button><button className="settings-preset-card" style={{padding: 14, textAlign: "left", borderRadius: 8, border: "1px solid var(--border)"}}><strong>严格物理防御</strong><p>高危操作拦截。</p></button></div>
 </div>
 <ProjectsSurface projects={[{id:"fixture",status:"online",mode:"work",cwd:"/tmp/example-project",label:"一条关联会话"}]} onOpenProject={noop} onNewProjectSession={noop} onSelectProjectFolder={noop}/>
</div>);
