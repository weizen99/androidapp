<%@ Page Language="C#" AutoEventWireup="true" %>
<%@ Import Namespace="System" %>
<%@ Import Namespace="System.Data" %>
<%@ Import Namespace="System.Data.SqlClient" %>
<%@ Import Namespace="System.Web.Script.Serialization" %>
<%@ Import Namespace="System.Collections.Generic" %>
<%@ Import Namespace="System.IO" %>

<%--
=============================================================================
  api_chat_search.aspx ── 對話庫 A：Gemini 時期（Google AI Studio）
  資料來源：stockchange.dbo.AI_Studio_ChatLogs
  原始匯出檔：androidapp/Google AI Studioinfo/<FileName>

  action=sessions 會話清單（一個會話一筆，含則數、起訖、原檔連結）
  action=search   分頁搜尋（kw / session / role / page / pageSize / sort）
                  不帶 page 時維持舊版扁平陣列（相容舊頁面）
  action=full     取單則完整內容（id = LogID）

  修正（2026-12-21）：
  1. 搜尋會話標題時不再「整段會話 390 筆全倒出來」假裝命中 → 改回傳 sessionHit，
     由前端顯示「找到會話 → 開啟會話／看原檔」，搜尋結果只列真正含關鍵字的訊息。
  2. Role 正規化：user/USER → USER，其餘（model/assistant/MODEL）→ MODEL。
  3. 排序改用 TRY_CONVERT(datetime2)（空字串與 Z 結尾時間都能排），
     並以 COUNT(*) OVER() 一次取得總筆數（少掃一次 11,000 筆全表）。
  4. 新增 session 參數：?session=<SessionTitle> 直接開某個會話（一個連結對應一個會話）。
=============================================================================
--%>

<script runat="server">

    private const string ConnStr = "Data Source=localhost;Initial Catalog=stockchange;Integrated Security=True;";
    private const int MaxPageSize = 50;
    private const int SnippetLen = 400;
    private const int PreviewLen = 4000;
    private const string ExportDir = "Google AI Studioinfo";

    // MsgTime 有近 3 成是空字串 → 用 FileModifyTime 補位；Z 結尾視為 UTC 轉 +8
    private const string RawTimeExpr =
        "CASE WHEN LTRIM(RTRIM(ISNULL(MsgTime,''))) LIKE '%Z' " +
        "THEN DATEADD(hour, 8, TRY_CONVERT(datetime2, LEFT(LTRIM(RTRIM(MsgTime)), 19))) " +
        "ELSE TRY_CONVERT(datetime2, NULLIF(LTRIM(RTRIM(MsgTime)), '')) END";
    private const string TimeExpr = "COALESCE(" + RawTimeExpr + ", FileModifyTime)";

    // user/USER → USER；model/assistant/MODEL → MODEL
    private const string RoleExpr =
        "CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(Role,'')))) = 'USER' THEN 'USER' ELSE 'MODEL' END";

    // 3,187 筆 Gemini「思考路徑」MsgTime 為空 → 以同會話前一則訊息的時間補位（SortTime），
    // 不再用匯入時間 FileModifyTime 當排序主鍵（否則 desc 排序時全部擠在最前面，看起來只剩 GEMINI）
    private const string BaseCte = @"
WITH Base AS (
    SELECT LogID, SessionTitle, MsgIndex,
           " + RoleExpr + @" AS RoleNorm,
           MsgTime, MentionedPrograms, ImageUrls, MsgContent, FileName, FileModifyTime,
           " + RawTimeExpr + @" AS OwnTime
    FROM dbo.AI_Studio_ChatLogs
),
Filled AS (
    SELECT Base.*,
           MAX(OwnTime) OVER (PARTITION BY SessionTitle ORDER BY MsgIndex ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS PrevTime
    FROM Base
),
Final AS (
    SELECT Filled.*, COALESCE(OwnTime, PrevTime, FileModifyTime) AS SortTime
    FROM Filled
) ";

    protected void Page_Load(object sender, EventArgs e)
    {
        Response.ContentType = "application/json";
        Response.Charset = "utf-8";
        Response.AddHeader("Access-Control-Allow-Origin", "*");
        Response.AddHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
        Response.AddHeader("Access-Control-Allow-Headers", "Content-Type");
        if (Request.HttpMethod == "OPTIONS") { Response.End(); return; }

        string action = (Request.QueryString["action"] ?? "").Trim().ToLower();
        string kw = (Request.QueryString["kw"] ?? "").Trim();

        try
        {
            if (action == "full") { WriteFull(); return; }
            if (action == "sessions") { WriteSessions(); return; }

            // 帶 page 參數（或帶 session）→ 分頁模式；否則維持舊行為
            bool paged = !string.IsNullOrEmpty(Request.QueryString["page"])
                      || !string.IsNullOrEmpty(Request.QueryString["session"]);
            string sort = (Request.QueryString["sort"] ?? "desc").Trim().ToLower() == "asc" ? "ASC" : "DESC";

            if (paged) WritePaged(kw, sort);
            else if (string.IsNullOrEmpty(kw)) { Response.Write("[]"); }
            else WriteLegacy(kw, sort);
        }
        catch (Exception ex)
        {
            WriteJson(new Dictionary<string, object> {
                { "error", ex.Message },
                { "total", 0 },
                { "items", new List<object>() }
            });
        }
    }

    // =========================================================================
    // action=sessions ── 會話清單（一個會話一筆，帶原檔連結）
    // =========================================================================
    private void WriteSessions()
    {
        var list = new List<object>();
        var files = new List<object>();
        string sql = @"SELECT SessionTitle, COUNT(*) AS Cnt,
                              MIN(" + TimeExpr + @") AS StartTime,
                              MAX(" + TimeExpr + @") AS EndTime,
                              MAX(FileName) AS FileName,
                              MAX(MsgIndex) AS MaxMsgIndex
                       FROM dbo.AI_Studio_ChatLogs
                       GROUP BY SessionTitle
                       ORDER BY MAX(" + TimeExpr + ") DESC";

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();
            using (SqlCommand cmd = new SqlCommand(sql, conn))
            using (SqlDataReader dr = cmd.ExecuteReader())
            {
                while (dr.Read())
                {
                    string fileName = dr["FileName"] == DBNull.Value ? "" : dr["FileName"].ToString();
                    list.Add(new Dictionary<string, object> {
                        { "title",    dr["SessionTitle"] == DBNull.Value ? "" : dr["SessionTitle"].ToString() },
                        { "count",    Convert.ToInt32(dr["Cnt"]) },
                        { "start",    FmtTime(dr["StartTime"]) },
                        { "end",      FmtTime(dr["EndTime"]) },
                        { "fileName", fileName },
                        { "exportUrl", ExportUrl(fileName) }
                    });
                }
            }

            // FileName 去重清單（一個檔名一筆，CrossAccount_Sync 等多會話共用只算一次）
            using (SqlCommand cmd = new SqlCommand(@"
                SELECT FileName, COUNT(*) AS Cnt, COUNT(DISTINCT SessionTitle) AS Sess,
                       MAX(" + TimeExpr + @") AS EndTime
                FROM dbo.AI_Studio_ChatLogs
                GROUP BY FileName
                ORDER BY MAX(" + TimeExpr + @") DESC", conn))
            using (SqlDataReader dr = cmd.ExecuteReader())
            {
                while (dr.Read())
                {
                    string fileName = dr["FileName"] == DBNull.Value ? "" : dr["FileName"].ToString();
                    files.Add(new Dictionary<string, object> {
                        { "fileName", fileName },
                        { "count",    Convert.ToInt32(dr["Cnt"]) },
                        { "sessions", Convert.ToInt32(dr["Sess"]) },
                        { "end",      FmtTime(dr["EndTime"]) }
                    });
                }
            }
        }

        WriteJson(new Dictionary<string, object> { { "sessions", list }, { "files", files }, { "total", list.Count } });
    }

    private string ExportUrl(string fileName)
    {
        if (string.IsNullOrEmpty(fileName)) return "";
        if (!fileName.EndsWith(".html", StringComparison.OrdinalIgnoreCase)) return "";
        try
        {
            string phys = Server.MapPath("~/" + ExportDir + "/" + fileName);
            if (!File.Exists(phys)) return "";
            return ExportDir + "/" + Uri.EscapeDataString(fileName);
        }
        catch { return ""; }
    }

    private static string FmtTime(object o)
    {
        if (o == null || o == DBNull.Value) return "";
        DateTime dt;
        if (o is DateTime) dt = (DateTime)o;
        else if (!DateTime.TryParse(o.ToString(), out dt)) return "";
        return dt.ToString("yyyy-MM-dd HH:mm");
    }

    // =========================================================================
    // 舊模式：扁平陣列（TOP 2000）
    // =========================================================================
    private void WriteLegacy(string kw, string sort)
    {
        string sql = @"SELECT TOP 2000 SessionTitle, MsgIndex, " + RoleExpr + @" AS Role, MsgTime,
                       MentionedPrograms, ImageUrls, MsgContent,
                       CONVERT(varchar, FileModifyTime, 120) AS FileModifyTime
                FROM dbo.AI_Studio_ChatLogs
                WHERE MentionedPrograms LIKE @kwLike
                   OR MsgContent LIKE @kwLike
                   OR SessionTitle LIKE @kwLike
                ORDER BY " + TimeExpr + " " + sort + ", MsgIndex " + sort;

        var list = new List<object>();

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();
            using (SqlCommand cmd = new SqlCommand(sql, conn))
            {
                cmd.Parameters.Add("@kwLike", SqlDbType.NVarChar, 420).Value = "%" + kw + "%";

                using (SqlDataReader dr = cmd.ExecuteReader())
                {
                    while (dr.Read())
                        list.Add(ReadRow(dr, false, kw));
                }
            }
        }

        JavaScriptSerializer js = new JavaScriptSerializer();
        js.MaxJsonLength = int.MaxValue;
        Response.Write(js.Serialize(list));
    }

    // =========================================================================
    // 新模式：分頁
    // =========================================================================
    private void WritePaged(string kw, string sort)
    {
        int page = ParseInt(Request.QueryString["page"], 1);
        int size = ParseInt(Request.QueryString["pageSize"], 20);
        if (page < 1) page = 1;
        if (size < 1) size = 20;
        if (size > MaxPageSize) size = MaxPageSize;
        int offset = (page - 1) * size;

        string session = (Request.QueryString["session"] ?? "").Trim();
        string file = (Request.QueryString["file"] ?? "").Trim();
        string role = (Request.QueryString["role"] ?? "").Trim().ToUpper();

        string where = " WHERE 1=1 ";
        if (session != "") where += " AND SessionTitle = @session ";
        if (file != "") where += " AND FileName = @file ";
        // 訊息命中只看內文與提及程式；會話標題命中另外用 sessionHits 呈現（不再把整段會話倒成一堆結果）
        if (kw != "") where += " AND (MsgContent LIKE @kwLike OR MentionedPrograms LIKE @kwLike) ";
        if (role == "USER" || role == "MODEL") where += " AND RoleNorm = @role ";

        var items = new List<object>();
        var sessionHits = new List<object>();
        int total = 0;

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();

            string sql = BaseCte + @"SELECT LogID, SessionTitle, MsgIndex, RoleNorm AS Role, MsgTime,
                                  MentionedPrograms, ImageUrls, MsgContent, FileName,
                                  CONVERT(varchar, FileModifyTime, 120) AS FileModifyTime,
                                  CONVERT(varchar(19), SortTime, 120) AS SortTime,
                                  CASE WHEN LTRIM(RTRIM(ISNULL(MsgTime,''))) = '' THEN 1 ELSE 0 END AS TimeEst,
                                  COUNT(*) OVER() AS TotalRows
                           FROM Final" + where +
                         " ORDER BY SortTime " + sort + ", MsgIndex " + sort +
                         " OFFSET @offset ROWS FETCH NEXT @size ROWS ONLY";

            using (SqlCommand cmd = new SqlCommand(sql, conn))
            {
                AddFilterParams(cmd, kw, session, role, file);
                cmd.Parameters.Add("@offset", SqlDbType.Int).Value = offset;
                cmd.Parameters.Add("@size", SqlDbType.Int).Value = size;

                using (SqlDataReader dr = cmd.ExecuteReader())
                {
                    while (dr.Read())
                    {
                        total = Convert.ToInt32(dr["TotalRows"]);
                        items.Add(ReadRow(dr, true, kw));
                    }
                }
            }

            // 超出頁碼範圍（0 列）或完全沒資料 → 另外取總數
            if (items.Count == 0)
            {
                using (SqlCommand cmd = new SqlCommand(BaseCte + "SELECT COUNT(*) FROM Final" + where, conn))
                {
                    AddFilterParams(cmd, kw, session, role, file);
                    total = Convert.ToInt32(cmd.ExecuteScalar());
                }
            }

            // 關鍵字符合會話標題（完整或部分）→ 另外列出「符合的會話」卡片，點了直接開該會話
            if (kw != "" && session == "")
            {
                string hitSql = @"SELECT TOP 20 SessionTitle, COUNT(*) AS Cnt, MAX(FileName) AS FileName,
                                         MIN(" + TimeExpr + @") AS StartTime, MAX(" + TimeExpr + @") AS EndTime
                                  FROM dbo.AI_Studio_ChatLogs
                                  WHERE SessionTitle LIKE @kwLike
                                  GROUP BY SessionTitle
                                  ORDER BY CASE WHEN SessionTitle = @kw THEN 0 ELSE 1 END, COUNT(*) DESC";
                using (SqlCommand cmd = new SqlCommand(hitSql, conn))
                {
                    cmd.Parameters.Add("@kwLike", SqlDbType.NVarChar, 420).Value = "%" + kw + "%";
                    cmd.Parameters.Add("@kw", SqlDbType.NVarChar, 400).Value = kw;
                    using (SqlDataReader dr = cmd.ExecuteReader())
                    {
                        while (dr.Read())
                        {
                            string fn = dr["FileName"] == DBNull.Value ? "" : dr["FileName"].ToString();
                            sessionHits.Add(new Dictionary<string, object> {
                                { "title", dr["SessionTitle"].ToString() },
                                { "count", Convert.ToInt32(dr["Cnt"]) },
                                { "start", FmtTime(dr["StartTime"]) },
                                { "end", FmtTime(dr["EndTime"]) },
                                { "exportUrl", ExportUrl(fn) }
                            });
                        }
                    }
                }
            }
        }

        WriteJson(new Dictionary<string, object> {
            { "total", total },
            { "page", page },
            { "pageSize", size },
            { "pages", (int)Math.Ceiling(total / (double)size) },
            { "session", session },
            { "sessionHits", sessionHits },
            { "items", items }
        });
    }

    private void AddFilterParams(SqlCommand cmd, string kw, string session, string role, string file = "")
    {
        if (kw != "") cmd.Parameters.Add("@kwLike", SqlDbType.NVarChar, 420).Value = "%" + kw + "%";
        if (session != "") cmd.Parameters.Add("@session", SqlDbType.NVarChar, 400).Value = session;
        if (!string.IsNullOrEmpty(file)) cmd.Parameters.Add("@file", SqlDbType.NVarChar, 400).Value = file;
        if (role == "USER" || role == "MODEL") cmd.Parameters.Add("@role", SqlDbType.VarChar, 10).Value = role;
    }

    // =========================================================================
    // action=full ── 單則完整內容
    // =========================================================================
    private void WriteFull()
    {
        int id;
        if (!int.TryParse(Request.QueryString["id"], out id))
        {
            WriteJson(new Dictionary<string, object> { { "error", "id 無效" } });
            return;
        }

        string content = "";
        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();
            using (SqlCommand cmd = new SqlCommand("SELECT MsgContent FROM dbo.AI_Studio_ChatLogs WHERE LogID = @id", conn))
            {
                cmd.Parameters.Add("@id", SqlDbType.Int).Value = id;
                object o = cmd.ExecuteScalar();
                if (o != null && o != DBNull.Value) content = o.ToString();
            }
        }

        WriteJson(new Dictionary<string, object> {
            { "id", id },
            { "content", content },
            { "length", content.Length }
        });
    }

    // =========================================================================
    // 共用
    // =========================================================================
    private object ReadRow(SqlDataReader dr, bool paged, string kw)
    {
        string content = dr["MsgContent"] == DBNull.Value ? "" : dr["MsgContent"].ToString();
        string mt = dr["MsgTime"] == DBNull.Value ? "" : dr["MsgTime"].ToString();
        string programs = dr["MentionedPrograms"] == DBNull.Value ? "" : dr["MentionedPrograms"].ToString();
        string imgs = dr["ImageUrls"] == DBNull.Value ? "" : dr["ImageUrls"].ToString();
        string fmt = dr["FileModifyTime"] == DBNull.Value ? "" : dr["FileModifyTime"].ToString();
        string title = dr["SessionTitle"] == DBNull.Value ? "" : dr["SessionTitle"].ToString();

        var row = new Dictionary<string, object> {
            { "SessionTitle",      title },
            { "MsgIndex",          dr["MsgIndex"] },
            { "Role",              dr["Role"].ToString() },
            { "MsgTime",           mt },
            { "MentionedPrograms", programs },
            { "ImageUrls",         imgs },
            { "FileModifyTime",    fmt }
        };

        if (paged)
        {
            // 分頁模式：只帶摘要與預覽，完整內容另外抓，避免大負載
            row["id"] = Convert.ToInt32(dr["LogID"]);
            row["charCount"] = content.Length;
            row["snippet"] = MakeSnippet(content, kw);
            row["preview"] = content.Length > PreviewLen ? content.Substring(0, PreviewLen) : content;
            row["truncated"] = content.Length > PreviewLen;
            string fn = "";
            try { fn = dr["FileName"] == DBNull.Value ? "" : dr["FileName"].ToString(); } catch { }
            row["fileName"] = fn;
            row["exportUrl"] = ExportUrl(fn);
            try
            {
                row["sortTime"] = dr["SortTime"] == DBNull.Value ? "" : dr["SortTime"].ToString();
                row["timeEstimated"] = Convert.ToInt32(dr["TimeEst"]) == 1;
            }
            catch { }
        }
        else
        {
            row["MsgContent"] = content;   // 舊模式：維持原樣，整包帶回
        }

        return row;
    }

    private static int ParseInt(string s, int def)
    {
        int v;
        return int.TryParse(s, out v) ? v : def;
    }

    private static string MakeSnippet(string text, string kw)
    {
        if (string.IsNullOrEmpty(text)) return "";

        int idx = -1;
        if (!string.IsNullOrEmpty(kw))
            idx = text.IndexOf(kw, StringComparison.OrdinalIgnoreCase);

        if (idx < 0)
            return text.Length > SnippetLen ? text.Substring(0, SnippetLen) + "…" : text;

        int start = Math.Max(0, idx - 80);
        int len = Math.Min(SnippetLen, text.Length - start);
        string s = text.Substring(start, len);
        return (start > 0 ? "…" : "") + s + (start + len < text.Length ? "…" : "");
    }

    private void WriteJson(object obj)
    {
        JavaScriptSerializer js = new JavaScriptSerializer();
        js.MaxJsonLength = int.MaxValue;
        Response.Write(js.Serialize(obj));
    }

</script>
