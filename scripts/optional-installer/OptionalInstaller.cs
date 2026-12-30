using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class Part {
    public string id {get;set;}
    public string name {get;set;}
    public long bytes {get;set;}
    public int files {get;set;}
}

internal sealed class Installer : Form {
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Script = Path.Combine(Root, "install-optional.ps1");
    static readonly Dictionary<string,string> Hints = new Dictionary<string,string> {
        {"browser","操作网页、填写表单和截取页面"},
        {"voice","在本机将语音转为文字，或朗读文字"},
        {"animation","制作三维动画，识别音频中的讲话内容"},
        {"promo","制作宣传片，分析视频内容"},
        {"chat","无需联网即可在本机进行基础对话"},
        {"office","转换和预览文档，增强课件 PDF 图文提取"},
        {"media","转换音视频格式，提取音轨和画面"}
    };
    static readonly string[] MediaUsers={"voice","animation","promo"};
    const int WidthUnits=680, Header=156, Row=56, Footer=112;
    static readonly Color Ink = Color.FromArgb(23,39,61), Muted = Color.FromArgb(80,99,121),
        Blue = Color.FromArgb(23,88,181), Pale = Color.FromArgb(235,244,255),
        Gray = Color.FromArgb(246,248,251), Red = Color.FromArgb(177,36,42);
    readonly List<CheckBox> choices = new List<CheckBox>();
    readonly Panel body = new Panel(), list = new Panel(), footer = new Panel();
    readonly TextBox target = new TextBox();
    readonly ProgressBar progress = new ProgressBar();
    readonly Timer timer = new Timer();
    readonly float scale;
    Button install;
    Label summary, status, mediaBadge;
    CheckBox media;
    Process child;
    string log;
    bool busy, finished, syncing, mediaManual;
    int S(int n) { return (int)Math.Round(n * scale); }
    Font Face(float size, bool bold) {
        return new Font("Microsoft YaHei UI", size * scale, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
    }
    T Place<T>(Control parent,T item,int x,int y,int w,int h) where T:Control {
        item.SetBounds(S(x),S(y),S(w),S(h)); parent.Controls.Add(item); return item;
    }
    Label TextAt(Control parent,string text,int x,int y,int w,int h,int size,Color fg,bool bold=false) {
        return Place(parent,new Label {Text=text, ForeColor=fg, Font=Face(size,bold), BackColor=Color.Transparent,
            TextAlign=ContentAlignment.MiddleLeft, UseMnemonic=false, AutoEllipsis=true},x,y,w,h);
    }
    Button ActionButton(Control parent,string text,int x,int y,int w,int h,bool primary,Action handler) {
        var b=Place(parent,new Button {Text=text,Font=Face(14,true),Cursor=Cursors.Hand,
            BackColor=primary?Blue:Color.White,ForeColor=primary?Color.White:Blue,FlatStyle=FlatStyle.Flat},x,y,w,h);
        b.FlatAppearance.BorderSize=primary?0:1; b.FlatAppearance.BorderColor=Color.FromArgb(197,212,232);
        b.Click+=delegate {handler();}; return b;
    }
    static string SizeText(long bytes) {
        return bytes>=1073741824L?(bytes/1073741824d).ToString("0.00")+"GiB":
            bytes>=1048576?(bytes/1048576d).ToString("0.0")+"MiB":Math.Ceiling(bytes/1024d)+"KiB";
    }
    static readonly string[] RootNames={"OwlAgent","OwlAgent-cloud-server"};
    const string Multiple="检测到桌面版和云端版，点击“确认安装”后可直接选择版本。";
    string multiplePath;
    static bool IsRoot(string dir) {
        return File.Exists(Path.Combine(dir,@"runtime\node\node.exe")) &&
               File.Exists(Path.Combine(dir,@"app\apps\backend\dist\index.js"));
    }
    // 只探测固定目录名，最多两层，不遍历用户文件夹。
    static string PackageIn(string parent,string name) {
        string candidate=Path.Combine(parent,name);
        if(IsRoot(candidate)) return candidate;
        candidate=Path.Combine(candidate,name);
        return IsRoot(candidate)?candidate:null;
    }
    static string ResolveRoot(string path,out string alternative) {
        alternative=null;
        var dir=new DirectoryInfo(path);
        if(IsRoot(dir.FullName)) return dir.FullName;
        if((dir.Name.Equals("app",StringComparison.OrdinalIgnoreCase) ||
            dir.Name.Equals("runtime",StringComparison.OrdinalIgnoreCase)) &&
            dir.Parent!=null && IsRoot(dir.Parent.FullName)) return dir.Parent.FullName;
        for(int depth=0;depth<2 && dir.Parent!=null && dir.Name.Equals("OwlAgent-components",StringComparison.OrdinalIgnoreCase);depth++) {
            dir=dir.Parent;
            if(IsRoot(dir.FullName)) return dir.FullName;
        }
        string desktop=PackageIn(dir.FullName,RootNames[0]), cloud=PackageIn(dir.FullName,RootNames[1]);
        if(desktop!=null) alternative=cloud;
        return desktop??cloud??"";
    }
    string ChooseVersion(string desktop,string cloud) {
        using(var box=new Form {Text="选择 OwlAgent 版本",FormBorderStyle=FormBorderStyle.FixedDialog,
            BackColor=Color.White,StartPosition=FormStartPosition.CenterParent,MaximizeBox=false,MinimizeBox=false,
            ShowInTaskbar=false,AutoScaleMode=AutoScaleMode.None,ClientSize=new Size(S(439),S(143))}) {
            TextAt(box,"检测到两个版本，功能要安装到哪个版本？",21,14,400,40,16,Ink,true);
            var desktopButton=ActionButton(box,"桌面版",23,71,186,45,true,delegate { box.DialogResult=DialogResult.Yes; });
            var cloudButton=ActionButton(box,"云端版",229,71,186,45,false,delegate { box.DialogResult=DialogResult.No; });
            box.CancelButton=null;
#if SELFTEST
            box.Opacity=0;
            box.Shown+=delegate { (testCloud?cloudButton:desktopButton).PerformClick(); };
#endif
            var result=box.ShowDialog(this);
            return result==DialogResult.Yes?desktop:result==DialogResult.No?cloud:null;
        }
    }
    string Detect() {
        var dir=new DirectoryInfo(Root);
        for(int n=0;n<3 && dir!=null;n++,dir=dir.Parent) {
            string second;
            string found=ResolveRoot(dir.FullName,out second);
            if(second!=null) {
                string parent=Path.GetDirectoryName(found);
                if(!second.StartsWith(parent+@"\",StringComparison.OrdinalIgnoreCase)) parent=Path.GetDirectoryName(parent);
                return multiplePath=parent;
            }
            if(found.Length>0) return found;
        }
        return "";
    }
    void Browse() {
        using(var d=new FolderBrowserDialog {Description="选择 OwlAgent 主包解压后的最外层文件夹，无需进入子目录。",ShowNewFolderButton=false}) {
            if(Directory.Exists(target.Text)) d.SelectedPath=target.Text;
            if(d.ShowDialog(this)!=DialogResult.OK) return;
            try {
                string second;
                ResolveRoot(d.SelectedPath,out second);
                multiplePath=second!=null?d.SelectedPath:null;
                target.Text=d.SelectedPath;
                UpdateSelection();
                target.SelectionStart=target.TextLength; target.ScrollToCaret();
            } catch(Exception e) {Message(e.Message,true);}
        }
    }
    void SetAll(bool value) {
        syncing=true;
        mediaManual=value;
        foreach(var c in choices) c.Checked=value;
        syncing=false;
        UpdateSelection();
    }
    void AddRow(Part p,int i) {
        var row=Place(list,new Panel {BackColor=Gray,Cursor=Cursors.Hand},0,i*Row,624,Row-4);
        var c=Place(row,new CheckBox {Text=p.name,AccessibleName=p.name,AccessibleDescription=Hints[p.id]+" "+SizeText(p.bytes),
            Tag=p,Font=Face(15,true),Cursor=Cursors.Hand,BackColor=Color.Transparent,ForeColor=Ink,Padding=new Padding(S(13),0,0,0)},0,1,462,26);
        var note=TextAt(row,Hints[p.id],31,25,450,23,13,Muted);
        var size=TextAt(row,SizeText(p.bytes),475,6,132,40,14,Muted,true);
        size.TextAlign=ContentAlignment.MiddleRight;
        choices.Add(c);
        if(p.id=="media") {
            media=c; c.Width=S(153);
            mediaBadge=TextAt(row,"配套安装",154,4,205,22,13,Blue,true);
            mediaBadge.Visible=false;
        }
        foreach(var item in new Control[]{row,note,size}) item.Click+=delegate {
            if(c.AutoCheck) c.Checked=!c.Checked;
            c.Focus();
        };
        c.CheckedChanged+=delegate {
            row.BackColor=c.Checked?Pale:Gray; c.ForeColor=c.Checked?Blue:Ink;
            if(syncing) return;
            if(c==media) mediaManual=c.Checked;
            UpdateSelection();
        };
    }
    void FitScreen(Size available) {
        int width=S(WidthUnits), maxHeight=S(Header+choices.Count*Row+Footer);
        ClientSize=new Size(width,Math.Min(maxHeight,available.Height-S(46)));
        int footerY=ClientSize.Height-S(Footer);
        body.SetBounds(0,0,width,footerY);
        footer.SetBounds(0,footerY,width,S(Footer));
        list.SetBounds(S(28),S(Header),S(624)+SystemInformation.VerticalScrollBarWidth,
            footerY-S(Header));
    }
    internal Installer() {
        Text="OwlAgent  ·  一键配置"; BackColor=Color.White; FormBorderStyle=FormBorderStyle.FixedSingle;
        MaximizeBox=false; StartPosition=FormStartPosition.CenterScreen;
        AutoScaleMode=AutoScaleMode.None;
        var screen=Screen.FromControl(this).WorkingArea;
        using(var g=CreateGraphics())
            scale=Math.Min(g.DpiX/96f,Math.Min((screen.Width-30f)/WidthUnits,(screen.Height-20f)/415f));
        Controls.Add(body); Controls.Add(footer);
        TextAt(body,"选择要安装的功能",25,7,450,40,24,Ink,true);
        TextAt(body,"OwlAgent",503,12,149,30,17,Blue,true).TextAlign=ContentAlignment.MiddleRight;
        TextAt(body,"选解压后的最外层文件夹即可，无需进入子目录。",26,46,630,24,14,Muted);
        TextAt(body,"根目录",26,75,70,34,14,Ink,true);
        Place(body,target,95,77,461,30); target.Font=Face(15,false);
        target.AccessibleName="OwlAgent 根目录"; target.Text=Detect();
        ActionButton(body,"浏览…",566,73,86,35,false,Browse);
        TextAt(body,"可选功能（共 "+Hints.Count+" 项）",26,114,290,36,16,Ink,true);
        ActionButton(body,"全选",501,117,71,31,false,delegate { SetAll(true); });
        ActionButton(body,"清空",581,117,71,31,false,delegate { SetAll(false); });
        list.AutoScroll=true; list.AccessibleName="可选功能列表"; body.Controls.Add(list);
        if(!File.Exists(Script)) throw new FileNotFoundException("找不到 install-optional.ps1，请完整解压配置包。");
        var parts=new JavaScriptSerializer().Deserialize<Part[]>(File.ReadAllText(Path.Combine(Root,"components.json"),Encoding.UTF8));
        if(parts==null || parts.Length!=Hints.Count) throw new InvalidDataException("组件清单不完整，请重新解压配置包。");
        var seen=new HashSet<string>();
        for(int i=0;i<parts.Length;i++) {
            var p=parts[i];
            if(p==null || p.id==null || !Hints.ContainsKey(p.id) || !seen.Add(p.id) || string.IsNullOrWhiteSpace(p.name) || p.bytes<0 || p.files<0)
                throw new InvalidDataException("组件信息缺失或重复，请重新解压配置包。");
            AddRow(p,i);
        }
        FitScreen(screen.Size);
        summary=TextAt(footer,"",26,10,452,32,15,Ink,true);
        install=ActionButton(footer,"确认安装",506,6,146,42,true,Start);
        progress.AccessibleName="安装进度"; Place(footer,progress,28,55,624,8);
        status=TextAt(footer,"",26,66,630,42,13,Muted);
        Shown+=delegate { target.SelectionStart=target.TextLength; target.ScrollToCaret(); };
        target.TextChanged+=delegate { UpdateSelection(); };
        timer.Interval=200; timer.Tick+=delegate { Poll(); };
        FormClosing+=delegate(object sender,FormClosingEventArgs e) { if(busy && e.CloseReason==CloseReason.UserClosing) {
            e.Cancel=true; Message("正在安装，请等待安装完成后再关闭。",false);
        }};
        UpdateSelection();
    }
    Part[] Chosen() {return choices.Where(c=>c.Checked).Select(c=>(Part)c.Tag).ToArray();}
    void Message(string text,bool error) { status.Text=text; status.ForeColor=error?Red:Muted; }
    void UpdateSelection() {
        if(busy) return;
        // 自动附带的音视频组件随最后一项依赖取消，用户单独选中的保留。
        bool required=choices.Any(c=>c.Checked && MediaUsers.Contains(((Part)c.Tag).id));
        syncing=true;
        media.Checked=mediaManual || required;
        media.AutoCheck=!required;
        mediaBadge.Visible=required;
        mediaBadge.Text=mediaManual?"其他已选功能需要此项":"已自动勾选";
        syncing=false;
        var selected=Chosen(); long total=selected.Sum(p=>p.bytes);
        summary.Text=string.Format("已选 {0} 项    ·    预计占用 {1}",selected.Length,SizeText(total));
        finished=false; install.Text="确认安装";
        bool ready=selected.Length>0 && !string.IsNullOrWhiteSpace(target.Text);
        install.Enabled=ready; install.BackColor=ready?Blue:Color.FromArgb(220,229,243);
        progress.Value=0;
        Message(string.IsNullOrWhiteSpace(target.Text)?"请选择 OwlAgent 主包解压后的最外层文件夹。":target.Text==multiplePath?Multiple:
            selected.Length==0?"勾选需要的功能后，点击“确认安装”。":
            required?"已选功能需要音视频处理，已计入容量。请在安装前退出 OwlAgent。":"安装前请退出 OwlAgent，确保目标磁盘有足够空间。",false);
    }

    static string TargetProblem(string dir) {
        if(dir.Length==0 || !IsRoot(dir)) return "未找到完整的 OwlAgent 主程序。请选择主包解压后的最外层文件夹。";
        // 脚本统一校验实际清单、选中的功能和 Python 加载路径。
        if(!File.Exists(Path.Combine(dir,@"app\scripts\components-v2.json")))
            return "请先升级 OwlAgent，再选择主包解压后的最外层文件夹。";
        return null;
    }
    void Start() {
        if(busy) return;
        if(finished) {Close();return;}
        try {
            var selected=Chosen(); if(selected.Length==0) return;
            string dir=target.Text.Trim().Trim('"');
            if(dir.Length<3 || !char.IsLetter(dir[0]) || dir[1]!=':' || (dir[2]!='\\' && dir[2]!='/') ||
                dir.IndexOf('"')>=0 || dir.Any(char.IsControl)) throw new IOException("请选择本机磁盘上的 OwlAgent 根目录。");
            string second, original=Path.GetFullPath(dir);
            dir=ResolveRoot(original,out second);
            if(second!=null) {
                dir=ChooseVersion(dir,second);
                if(dir==null) return;
            }
            if(dir.Length==0 && new DirectoryInfo(original).Name.Equals("OwlAgent-components",StringComparison.OrdinalIgnoreCase))
                throw new IOException("这是配置包。请选择 OwlAgent 主包解压后的最外层文件夹。");
            string problem=TargetProblem(dir);
            if(problem!=null) throw new IOException(problem);
            log=Path.Combine(Path.GetTempPath(),"OwlAgent-"+Guid.NewGuid().ToString("N")+".log");
            var psi=new ProcessStartInfo {
                FileName=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"WindowsPowerShell","v1.0","powershell.exe"),
                Arguments="-NoProfile -ExecutionPolicy Bypass -File \""+Script+"\" -Target \""+dir+"\" -Modules \""+
                    string.Join(",",selected.Select(p=>p.id))+"\" -NonInteractive -ProgressFile \""+log+"\"",
                WorkingDirectory=Root,CreateNoWindow=true,UseShellExecute=false,WindowStyle=ProcessWindowStyle.Hidden
            };
            child=Process.Start(psi);
            if(child==null) throw new IOException("未能启动安装脚本。");
            busy=true;body.Enabled=false;install.Enabled=false;install.Text="安装中";
            progress.Value=0;Message("正在准备安装…",false);timer.Start();
        } catch(Exception e) {Message(e.Message,true);}
    }
    void Poll() {
        if(!busy) return;
        bool exited=child.HasExited; string message="";
        try {
            using(var file=new FileStream(log,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
            using(var reader=new StreamReader(file,Encoding.UTF8)) {
                string line;
                while((line=reader.ReadLine())!=null) {
                    int i=line.IndexOf(' '), n;
                    if(i<=0 || !int.TryParse(line.Substring(0,i),out n) || n<0 || n>100) continue;
                    message=line.Substring(i+1).Trim();
                    progress.Value=n;
                }
            }
        } catch(IOException) {} catch(UnauthorizedAccessException) {}
        if(!exited) {
            if(message.Length>0) Message(progress.Value+"%   "+message,false);
            return;
        }
        timer.Stop(); int code=child.ExitCode; child.Dispose(); child=null;
        busy=false; body.Enabled=true; install.Enabled=true;
        finished=code==0 && progress.Value==100;
        if(finished) {
            Message("安装完成。请重新启动 OwlAgent，使用已安装的功能。",false);
            status.ForeColor=Color.FromArgb(0,117,90); install.Text="完成";
        } else {
            install.Text="重试";
            if(!message.StartsWith("错误")) message="安装未完成，返回码 "+code+"。请确认配置包已完整解压且目录可写。";
            Message(message,true);
#if !SELFTEST
            if(message.Length>60) MessageBox.Show(this,message,Text,MessageBoxButtons.OK,MessageBoxIcon.Warning);
#endif
        }
    }
    [STAThread]
    static int Main(string[] args) {
        Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
        try {
            using(var form=new Installer()) {
#if SELFTEST
                form.Test(args[0]);
#else
                Application.Run(form);
#endif
            }
            return 0;
        } catch(Exception e) {
#if SELFTEST
            Console.Error.WriteLine(e); 
#else
            MessageBox.Show(e.Message,"OwlAgent 一键配置",MessageBoxButtons.OK,MessageBoxIcon.Error);
#endif
            return 1;
        }
    }
#if SELFTEST
    bool testCloud;
    protected override bool ShowWithoutActivation {get {return true;}}
    CheckBox Choice(string id) {return choices.Single(c=>((Part)c.Tag).id==id);}
    void Render(string path) {
        Application.DoEvents();
        using(var bmp=new Bitmap(Width,Height)) {
            DrawToBitmap(bmp,new Rectangle(0,0,Width,Height)); bmp.Save(path);
        }
    }
    void TestLayout(int width,int height) {
        FitScreen(new Size(width,height-48)); PerformLayout(); Application.DoEvents();
        if(list.Height<=0 || list.Bottom>body.Height || footer.Top<body.Bottom || footer.Bottom>ClientSize.Height ||
            install.Top<0 || install.Bottom>footer.Height || status.Bottom>footer.Height || install.Right>ClientSize.Width)
            throw new Exception("footer out of bounds");
        int bottom=footer.Top+install.Bottom;
        list.ScrollControlIntoView(choices.Last().Parent); Application.DoEvents();
        if(choices.Last().Parent.Bottom>list.ClientSize.Height+1 || bottom!=footer.Top+install.Bottom)
            throw new Exception("scroll to last");
        list.ScrollControlIntoView(choices.First().Parent); Application.DoEvents();
        if(choices.First().Parent.Top<0 || bottom!=footer.Top+install.Bottom)
            throw new Exception("scroll to first");
        Console.WriteLine(width+"x"+height+" scale="+scale+" listScroll="+list.VerticalScroll.Visible+" installBottom="+bottom+" clientHeight="+ClientSize.Height);
    }
    void Test(string path) {
        Opacity=0; ShowInTaskbar=false; StartPosition=FormStartPosition.Manual;
        Location=new Point(-30000,-30000); Show(); Application.DoEvents();
        if(install.Enabled || Chosen().Length!=0 || !Directory.Exists(Path.Combine(target.Text,"app"))) throw new Exception("initial");
        var order=new JavaScriptSerializer().Deserialize<Part[]>(File.ReadAllText(Path.Combine(Root,"components.json"),Encoding.UTF8));
        SetAll(true); if(Chosen().Length!=7 || !Chosen().Select(p=>p.id).SequenceEqual(order.Select(p=>p.id))) throw new Exception("order/all");
        SetAll(false); if(install.Enabled || media.Checked || !media.AutoCheck) throw new Exception("clear");
        foreach(string id in MediaUsers) {
            Choice(id).Checked=true;
            if(Chosen().Length!=2 || !media.Checked || media.AutoCheck ||
                !summary.Text.Contains(SizeText(((Part)Choice(id).Tag).bytes+((Part)media.Tag).bytes))) throw new Exception(id+" missing media");
            Choice(id).Checked=false;
            if(media.Checked || !media.AutoCheck) throw new Exception("media not released");
        }
        Choice("voice").Checked=true; Choice("promo").Checked=true;
        if(Chosen().Length!=3) throw new Exception("dedup");
        Choice("voice").Checked=false;
        if(!media.Checked) throw new Exception("shared media");
        Choice("promo").Checked=false;
        media.Checked=true;
        Choice("animation").Checked=true; Choice("animation").Checked=false;
        if(!media.Checked || Chosen().Length!=1 || !media.AutoCheck) throw new Exception("standalone media");
        media.Checked=false; Choice("office").Checked=true;
        if(Chosen().Length!=1 || media.Checked) throw new Exception("office");
        Console.WriteLine("PASS: order, 7 items, no default selection, independent office/media, media dependency, deduplicated bytes");
        Choice("voice").Checked=true;
        string original=target.Text; target.Text=@"D:\OwlAgent";
        target.SelectionStart=target.TextLength; target.ScrollToCaret(); Application.DoEvents();
        FitScreen(new Size(S(960),S(840)));
        list.ScrollControlIntoView(choices.First().Parent);
        Render(path);
        string other=Path.Combine(Path.GetDirectoryName(original),"OtherApp");
        string legacy=Path.Combine(Path.GetDirectoryName(original),"Legacy");
        string outer=Path.GetDirectoryName(original), second;
        foreach(string p in new[]{original,outer,Path.Combine(original,"app"),Path.Combine(original,"runtime"),Path.Combine(outer,"OwlAgent-components")}) {
            if(ResolveRoot(p,out second)!=original || second!=null) throw new Exception("resolve "+p);
        }
        string both=Path.Combine(outer,"自定义解压目录");
        string first=ResolveRoot(both,out second);
        if(first!=Path.Combine(both,"OwlAgent","OwlAgent") || second!=Path.Combine(both,"OwlAgent-cloud-server")) throw new Exception("two packages");
        if(ChooseVersion(first,second)!=first) throw new Exception("desktop dialog");
        testCloud=true;
        if(ChooseVersion(first,second)!=second) throw new Exception("cloud dialog");
        Console.WriteLine("PASS: outer/app/runtime/components, nested packages, desktop and cloud buttons");
        target.Text=other; Start(); if(busy || !status.Text.Contains("完整的 OwlAgent")) throw new Exception("wrong app");
        target.Text=legacy; Start(); if(busy || !status.Text.Contains("先升级 OwlAgent")) throw new Exception("old release");
        target.Text=Path.Combine(outer,"VersionE"); Start();
        if(busy || !status.Text.Contains("先升级 OwlAgent")) throw new Exception("version E");
        Console.WriteLine("PASS: unrelated app rejected, older releases offered upgrade");
        target.Text=outer;
        TestLayout(1280,720); TestLayout(1366,768);
        target.Text=@"D:\OwlAgent";
        Render(Path.Combine(Path.GetDirectoryName(path),"preview-small.png"));
        target.Text=outer;
        Start();
        if(!busy || !child.WaitForExit(15000)) throw new Exception("start: "+status.Text);
        Poll(); if(!finished || progress.Value!=100) throw new Exception("success: "+status.Text);
        SetAll(false); Choice("promo").Checked=true; Start();
        if(!busy || !child.WaitForExit(15000)) throw new Exception("retry");
        Poll(); if(finished || progress.Value==100 || !status.Text.StartsWith("错误：") || install.Text!="重试") throw new Exception("failure: "+status.Text);
        Console.WriteLine("Expected failure: "+status.Text);
        Console.WriteLine("PASS: auto target, none/all/clear, render, selected IDs, UTF-8, success/failed status, retry ready");
    }
#endif
}

