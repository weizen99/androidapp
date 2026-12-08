<%@ Page Language="C#" AutoEventWireup="true" %>
<%@ Import Namespace="System" %>
<%@ Import Namespace="System.Data" %>
<%@ Import Namespace="System.Data.SqlClient" %>
<%@ Import Namespace="System.Web.Script.Serialization" %>
<%@ Import Namespace="System.Collections.Generic" %>

<%--
=============================================================================
  api_chat_search.aspx ── 舊對話庫（Gemini 時期）查詢 API
  資料來源：stockchange.dbo.AI_Studio_ChatLogs

  向後相容：不帶 page 參數時，仍回傳原本的扁平陣列（既有頁面不受影響）
  新增功能：帶 page 參數 → 回傳分頁物件；支援 sort=asc|desc

  action=full&id=LogID   取單則完整內容
=============================================================================
--%>

<script runat="server">

    private const string ConnStr = "Data Source=localhost;Initial Catalog=stockchange;Integrated Security=True;";
    private const int MaxPageSize = 50;
    private const int SnippetLen = 400;
    private const int PreviewLen = 4000;

    // MsgTime 有近 3 成是空字串 → 用 FileModifyTime 補位，避免舊資料全擠在最前面
    private const string OrderExpr =
        "ISNULL(NULLIF(MsgTime, ''), CONVERT(varchar(19), FileModifyTime, 120))";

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

            if (string.IsNullOrEmpty(kw))
            {
                Response.Write("[]");
                return;
            }

            // 帶 page 參數 → 分頁模式；否則維持舊行為
            bool paged = !string.IsNullOrEmpty(Request.QueryString["page"]);
            string sort = (Request.QueryString["sort"] ?? "desc").Trim().ToLower() == "asc" ? "ASC" : "DESC";

            if (paged) WritePaged(kw, sort);
            else WriteLegacy(kw, sort);
        }
        catch (Exception)
        {
            Response.Write("[]");
        }
    }

    // =========================================================================
    // 舊模式：扁平陣列（TOP 2000）
    // =========================================================================
    private void WriteLegacy(string kw, string sort)
    {
        bool exact = IsExactSession(kw);
        string sql = exact
            ? @"SELECT TOP 2000 SessionTitle, MsgIndex, Role, MsgTime,
                       MentionedPrograms, ImageUrls, MsgContent,
                       CONVERT(varchar, FileModifyTime, 120) AS FileModifyTime
                FROM dbo.AI_Studio_ChatLogs
                WHERE SessionTitle = @kw
                ORDER BY " + OrderExpr + " " + sort + ", MsgIndex " + sort
            : @"SELECT TOP 2000 SessionTitle, MsgIndex, Role, MsgTime,
                       MentionedPrograms, ImageUrls, MsgContent,
                       CONVERT(varchar, FileModifyTime, 120) AS FileModifyTime
                FROM dbo.AI_Studio_ChatLogs
                WHERE MentionedPrograms LIKE @kwLike
                   OR MsgContent LIKE @kwLike
                   OR SessionTitle LIKE @kwLike
                ORDER BY " + OrderExpr + " " + sort + ", MsgIndex " + sort;

        var list = new List<object>();

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();
            using (SqlCommand cmd = new SqlCommand(sql, conn))
            {
                AddKw(cmd, kw, exact);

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

        bool exact = IsExactSession(kw);

        string where = exact
            ? " WHERE SessionTitle = @kw "
            : " WHERE MentionedPrograms LIKE @kwLike OR MsgContent LIKE @kwLike OR SessionTitle LIKE @kwLike ";

        var items = new List<object>();
        int total = 0;

        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();

            using (SqlCommand cmd = new SqlCommand("SELECT COUNT(*) FROM dbo.AI_Studio_ChatLogs" + where, conn))
            {
                AddKw(cmd, kw, exact);
                total = Convert.ToInt32(cmd.ExecuteScalar());
            }

            if (total > 0)
            {
                string sql = @"SELECT LogID, SessionTitle, MsgIndex, Role, MsgTime,
                                      MentionedPrograms, ImageUrls, MsgContent,
                                      CONVERT(varchar, FileModifyTime, 120) AS FileModifyTime
                               FROM dbo.AI_Studio_ChatLogs" + where +
                             " ORDER BY " + OrderExpr + " " + sort + ", MsgIndex " + sort +
                             " OFFSET @offset ROWS FETCH NEXT @size ROWS ONLY";

                using (SqlCommand cmd = new SqlCommand(sql, conn))
                {
                    AddKw(cmd, kw, exact);
                    cmd.Parameters.Add("@offset", SqlDbType.Int).Value = offset;
                    cmd.Parameters.Add("@size", SqlDbType.Int).Value = size;

                    using (SqlDataReader dr = cmd.ExecuteReader())
                    {
                        while (dr.Read())
                            items.Add(ReadRow(dr, true, kw));
                    }
                }
            }
        }

        WriteJson(new Dictionary<string, object> {
            { "total", total },
            { "page", page },
            { "pageSize", size },
            { "pages", (int)Math.Ceiling(total / (double)size) },
            { "items", items }
        });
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

        var row = new Dictionary<string, object> {
            { "SessionTitle",      dr["SessionTitle"] == DBNull.Value ? "" : dr["SessionTitle"].ToString() },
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
        }
        else
        {
            row["MsgContent"] = content;   // 舊模式：維持原樣，整包帶回
        }

        return row;
    }

    private bool IsExactSession(string kw)
    {
        using (SqlConnection conn = new SqlConnection(ConnStr))
        {
            conn.Open();
            using (SqlCommand cmd = new SqlCommand("SELECT COUNT(*) FROM dbo.AI_Studio_ChatLogs WHERE SessionTitle = @t", conn))
            {
                cmd.Parameters.Add("@t", SqlDbType.NVarChar, 400).Value = kw;
                return Convert.ToInt32(cmd.ExecuteScalar()) > 0;
            }
        }
    }

    private void AddKw(SqlCommand cmd, string kw, bool exact)
    {
        if (exact) cmd.Parameters.Add("@kw", SqlDbType.NVarChar, 400).Value = kw;
        else cmd.Parameters.Add("@kwLike", SqlDbType.NVarChar, 420).Value = "%" + kw + "%";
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
