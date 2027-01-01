<%@ Page Language="C#" AutoEventWireup="true" %>
<%@ Import Namespace="System" %>
<%@ Import Namespace="System.Data" %>
<%@ Import Namespace="System.Data.SqlClient" %>
<%@ Import Namespace="System.Web.Script.Serialization" %>
<%@ Import Namespace="System.Collections.Generic" %>
<%@ Import Namespace="System.Globalization" %>

<%--
=============================================================================
  api_zen_chat_search.aspx ── WorkBuddy 對話查詢 API
  資料來源：stockchange.dbo.Zen_ChatLogs（WorkBuddy: main / weizen99）
            + stockchange.dbo.Zen_Pipi_ChatLogs（Muse 皮皮）
            + stockchange.dbo.Zen_Qwen_ChatLogs（千問辦公 QwenWork）
            （與 AI_Studio_ChatLogs 分開存放）

  action=meta    回傳帳號清單、會話清單、總筆數
  action=search  分頁搜尋（kw / account / session / from / to / page / pageSize）
  action=full    取單則完整內容（id）

  設計重點：一律分頁，不一次吐全部，避免大負載拖垮 16G 機器
=============================================================================
--%>

<script runat="server">

    private const string ConnStr = "Data Source=localhost;Initial Catalog=stockchange;Integrated Security=True;";
    private const int MaxPageSize = 50;
    private const int SnippetLen = 400;
    private const int PreviewLen = 4000;
    // 皮皮對話庫的 Id 統一加上 1000000 偏移、千問對話庫加 2000000 偏移，
    // 避免三張表的 Id 撞號；action=full 靠偏移分辨要查哪一張表
    private const long PipiIdOffset = 1000000;
    private const long QwenIdOffset = 2000000;
    private const string AllLogsSql = @"(
                SELECT Id, SessionId, SessionTitle, Account, MsgIndex, Role, Model,
                       MsgTime, MsgContent, CharCount, ToolCalls, ContextTokens
                FROM dbo.Zen_ChatLogs
                UNION ALL
                SELECT Id + 1000000 AS Id, SessionId, SessionTitle, Account, MsgIndex, Role, Model,
                       MsgTime, MsgContent, CharCount, ToolCalls, ContextTokens
                FROM dbo.Zen_Pipi_ChatLogs
                UNION ALL
                SELECT Id + 2000000 AS Id, SessionId, SessionTitle, Account, MsgIndex, Role, Model,
                       MsgTime, MsgContent, CharCount, ToolCalls, ContextTokens
                FROM dbo.Zen_Qwen_ChatLogs
            ) AS T";

    protected void Page_Load(object sender, EventArgs e)
    {
        Response.ContentType = "application/json";
        Response.Charset = "utf-8";
        Response.AddHeader("Access-Control-Allow-Origin", "*");
        Response.AddHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
        Response.AddHeader("Access-Control-Allow-Headers", "Content-Type");
        if (Request.HttpMethod == "OPTIONS") { Response.End(); return; }

        string action = (Request.QueryString["action"] ?? "search").Trim().ToLower();

        try
        {
            switch (action)
            {
                case "meta":   WriteMeta();   break;
                case "full":   WriteFull();   break;
                default:       WriteSearch(); break;
            }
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
    // action=meta ── 帳號 / 會話清單
    // =========================================================================
    private void WriteMeta()
    {
        var accounts = new List<object>();
        var sessions = new List<object>();
        int total = 0;

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();

            using (SqlCommand cmd = new SqlCommand(@"
                SELECT Account, COUNT(*) AS Cnt, COUNT(DISTINCT SessionId) AS Sess
                FROM " + AllLogsSql + @"
                GROUP BY Account
                ORDER BY Cnt DESC", conn))
            using (SqlDataReader dr = cmd.ExecuteReader())
            {
                while (dr.Read())
                {
                    accounts.Add(new Dictionary<string, object> {
                        { "name",   dr["Account"].ToString() },
                        { "count",  Convert.ToInt32(dr["Cnt"]) },
                        { "sessions", Convert.ToInt32(dr["Sess"]) }
                    });
                    total += Convert.ToInt32(dr["Cnt"]);
                }
            }

            using (SqlCommand cmd = new SqlCommand(@"
                SELECT SessionId,
                       MAX(SessionTitle) AS Title,
                       MAX(Account)      AS Account,
                       COUNT(*)          AS Cnt,
                       MIN(MsgTime)      AS StartTime,
                       MAX(MsgTime)      AS EndTime
                FROM " + AllLogsSql + @"
                GROUP BY SessionId
                ORDER BY MAX(MsgTime) DESC", conn))
            using (SqlDataReader dr = cmd.ExecuteReader())
            {
                while (dr.Read())
                {
                    string sAcc = dr["Account"] == DBNull.Value ? "" : dr["Account"].ToString();
                    string sLib = sAcc == "pipi" ? "pipi" : (sAcc == "qwen" ? "qwen" : "workbuddy");
                    sessions.Add(new Dictionary<string, object> {
                        { "id",      dr["SessionId"].ToString() },
                        { "title",   dr["Title"] == DBNull.Value ? "" : dr["Title"].ToString() },
                        { "account", sAcc },
                        { "lib",     sLib },
                        { "count",   Convert.ToInt32(dr["Cnt"]) },
                        { "start",   dr["StartTime"] == DBNull.Value ? "" : Convert.ToDateTime(dr["StartTime"]).ToString("yyyy-MM-dd HH:mm") },
                        { "end",     dr["EndTime"] == DBNull.Value ? "" : Convert.ToDateTime(dr["EndTime"]).ToString("yyyy-MM-dd HH:mm") }
                    });
                }
            }
        }

        WriteJson(new Dictionary<string, object> {
            { "accounts", accounts },
            { "sessions", sessions },
            { "total",    total }
        });
    }

    // =========================================================================
    // action=search ── 分頁搜尋
    // =========================================================================
    private void WriteSearch()
    {
        string kw      = (Request.QueryString["kw"] ?? "").Trim();
        string account = (Request.QueryString["account"] ?? "").Trim();
        string lib     = (Request.QueryString["lib"] ?? "").Trim().ToLower();
        // lib=workbuddy → 只查 WorkBuddy 兩個帳號（main / weizen99），不含皮皮與千問
        // lib=pipi / lib=qwen → 直接鎖該帳號
        int wbOnly = 0;
        if (lib == "workbuddy" || account.Equals("workbuddy", StringComparison.OrdinalIgnoreCase)) { wbOnly = 1; account = ""; }
        else if (lib == "pipi") { account = "pipi"; }
        else if (lib == "qwen") { account = "qwen"; }
        string session = (Request.QueryString["session"] ?? "").Trim();
        string from    = (Request.QueryString["from"] ?? "").Trim();
        string to      = (Request.QueryString["to"] ?? "").Trim();
        string role    = (Request.QueryString["role"] ?? "").Trim();

        // 排序方向：desc = 最新在前（預設）；asc = 由舊到新（方便順讀）
        string sort = (Request.QueryString["sort"] ?? "desc").Trim().ToLower() == "asc" ? "ASC" : "DESC";

        int page = ParseInt(Request.QueryString["page"], 1);
        int size = ParseInt(Request.QueryString["pageSize"], 20);
        if (page < 1) page = 1;
        if (size < 1) size = 20;
        if (size > MaxPageSize) size = MaxPageSize;
        int offset = (page - 1) * size;

        DateTime dtFrom, dtTo;
        bool hasFrom = DateTime.TryParseExact(from, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out dtFrom);
        bool hasTo   = DateTime.TryParseExact(to,   "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out dtTo);
        if (hasTo) dtTo = dtTo.AddDays(1);   // 含當天

        string where = @" WHERE 1=1
            AND (@wbOnly = 0 OR Account NOT IN ('pipi', 'qwen'))
            AND (@kw = '' OR MsgContent LIKE @kwLike OR SessionTitle LIKE @kwLike)
            AND (@acct = '' OR Account = @acct)
            AND (@sid = '' OR SessionId = @sid)
            AND (@role = '' OR Role = @role)
            AND (@hasFrom = 0 OR MsgTime >= @fromDt)
            AND (@hasTo = 0 OR MsgTime < @toDt)";

        var items = new List<object>();
        int total = 0;

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();

            using (SqlCommand cmd = new SqlCommand("SELECT COUNT(*) FROM " + AllLogsSql + where, conn))
            {
                AddParams(cmd, kw, account, session, role, hasFrom, dtFrom, hasTo, dtTo, wbOnly);
                total = Convert.ToInt32(cmd.ExecuteScalar());
            }

            if (total > 0)
            {
                string sql = @"
                    SELECT Id, SessionId, SessionTitle, Account, MsgIndex, Role, Model,
                           MsgTime, MsgContent, CharCount, ToolCalls, ContextTokens
                    FROM " + AllLogsSql + where + @"
                    ORDER BY MsgTime " + sort + @", Id " + sort + @"
                    OFFSET @offset ROWS FETCH NEXT @size ROWS ONLY";

                using (SqlCommand cmd = new SqlCommand(sql, conn))
                {
                    AddParams(cmd, kw, account, session, role, hasFrom, dtFrom, hasTo, dtTo, wbOnly);
                    cmd.Parameters.Add("@offset", SqlDbType.Int).Value = offset;
                    cmd.Parameters.Add("@size", SqlDbType.Int).Value = size;

                    using (SqlDataReader dr = cmd.ExecuteReader())
                    {
                        while (dr.Read())
                        {
                            string content = dr["MsgContent"] == DBNull.Value ? "" : dr["MsgContent"].ToString();

                            items.Add(new Dictionary<string, object> {
                                { "id",            Convert.ToInt64(dr["Id"]) },
                                { "sessionId",     dr["SessionId"].ToString() },
                                { "sessionTitle",  dr["SessionTitle"] == DBNull.Value ? "" : dr["SessionTitle"].ToString() },
                                { "account",       dr["Account"] == DBNull.Value ? "" : dr["Account"].ToString() },
                                { "msgIndex",      Convert.ToInt32(dr["MsgIndex"]) },
                                { "role",          dr["Role"].ToString() },
                                { "model",         dr["Model"] == DBNull.Value ? "" : dr["Model"].ToString() },
                                { "msgTime",       dr["MsgTime"] == DBNull.Value ? "" : Convert.ToDateTime(dr["MsgTime"]).ToString("yyyy-MM-dd HH:mm:ss") },
                                { "charCount",     Convert.ToInt32(dr["CharCount"]) },
                                { "toolCalls",     dr["ToolCalls"] == DBNull.Value ? 0 : Convert.ToInt32(dr["ToolCalls"]) },
                                { "contextTokens", dr["ContextTokens"] == DBNull.Value ? 0 : Convert.ToInt32(dr["ContextTokens"]) },
                                { "snippet",       MakeSnippet(content, kw) },
                                { "preview",       content.Length > PreviewLen ? content.Substring(0, PreviewLen) : content },
                                { "truncated",     content.Length > PreviewLen }
                            });
                        }
                    }
                }
            }
        }

        WriteJson(new Dictionary<string, object> {
            { "total",    total },
            { "page",     page },
            { "pageSize", size },
            { "pages",    (int)Math.Ceiling(total / (double)size) },
            { "items",    items }
        });
    }

    // =========================================================================
    // action=full ── 取單則完整內容
    // =========================================================================
    private void WriteFull()
    {
        long id;
        if (!long.TryParse(Request.QueryString["id"], out id))
        {
            WriteJson(new Dictionary<string, object> { { "error", "id 無效" } });
            return;
        }

        // id >= 2000000 → 千問（Zen_Qwen_ChatLogs）；1000000~1999999 → 皮皮（Zen_Pipi_ChatLogs）；
        // 其餘 → WorkBuddy（Zen_ChatLogs）
        bool isQwen = id >= QwenIdOffset;
        bool isPipi = !isQwen && id >= PipiIdOffset;
        long realId = isQwen ? id - QwenIdOffset : (isPipi ? id - PipiIdOffset : id);
        string srcTable = isQwen ? "dbo.Zen_Qwen_ChatLogs"
                        : (isPipi ? "dbo.Zen_Pipi_ChatLogs" : "dbo.Zen_ChatLogs");

        string content = "";
        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();
            using (SqlCommand cmd = new SqlCommand("SELECT MsgContent FROM " + srcTable + " WHERE Id = @id", conn))
            {
                cmd.Parameters.Add("@id", SqlDbType.BigInt).Value = realId;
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
    private void AddParams(SqlCommand cmd, string kw, string account, string session,
                           string role, bool hasFrom, DateTime dtFrom, bool hasTo, DateTime dtTo, int wbOnly = 0)
    {
        cmd.Parameters.Add("@wbOnly", SqlDbType.Int).Value = wbOnly;
        cmd.Parameters.Add("@kw", SqlDbType.NVarChar, 400).Value = kw;
        cmd.Parameters.Add("@kwLike", SqlDbType.NVarChar, 420).Value = "%" + kw + "%";
        cmd.Parameters.Add("@acct", SqlDbType.VarChar, 64).Value = account;
        cmd.Parameters.Add("@sid", SqlDbType.VarChar, 40).Value = session;
        cmd.Parameters.Add("@role", SqlDbType.VarChar, 10).Value = role;
        cmd.Parameters.Add("@hasFrom", SqlDbType.Int).Value = hasFrom ? 1 : 0;
        cmd.Parameters.Add("@fromDt", SqlDbType.DateTime2).Value = hasFrom ? (object)dtFrom : DBNull.Value;
        cmd.Parameters.Add("@hasTo", SqlDbType.Int).Value = hasTo ? 1 : 0;
        cmd.Parameters.Add("@toDt", SqlDbType.DateTime2).Value = hasTo ? (object)dtTo : DBNull.Value;
    }

    private static int ParseInt(string s, int def)
    {
        int v;
        return int.TryParse(s, out v) ? v : def;
    }

    /// <summary>擷取關鍵字前後文；沒有關鍵字就取開頭</summary>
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
