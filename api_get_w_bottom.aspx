<%@ Page Language="C#" AutoEventWireup="true" CodePage="65001" %>
<%@ Import Namespace="System" %>
<%@ Import Namespace="System.Data" %>
<%@ Import Namespace="System.Data.SqlClient" %>
<%@ Import Namespace="System.Web.Script.Serialization" %>
<%@ Import Namespace="System.Collections.Generic" %>

<script runat="server">
protected void Page_Load(object sender, EventArgs e)
{
    Response.ContentType = "application/json";
    Response.Charset = "utf-8";
    Response.AddHeader("Access-Control-Allow-Origin", "*");
    Response.AddHeader("Cache-Control", "no-store");
    if (Request.HttpMethod == "OPTIONS") { Response.End(); return; }

    string connStr = "Data Source=pc048000110;Initial Catalog=stockchangedate;Integrated Security=True;";

    int reqDate = 0;
    int.TryParse(Request.QueryString["date"], out reqDate);
    string reqStatus = (Request.QueryString["status"] ?? "").Trim();
    string reqLevel = (Request.QueryString["level"] ?? "").Trim();
    int minScore = 0;
    int.TryParse(Request.QueryString["minscore"], out minScore);
    string mode = (Request.QueryString["mode"] ?? "").Trim();   // "dates" → 只回傳可用掃描日清單

    var list = new List<Dictionary<string, object>>();

    try
    {
        using (SqlConnection conn = new SqlConnection(connStr))
        {
            conn.Open();

            // ---- 模式 A：回傳所有可用掃描日（給下拉選單） ----
            if (mode == "dates")
            {
                string sqlDates = @"
                    SELECT [ScanDate], COUNT(*) AS 筆數
                    FROM dbo.Pattern_W_Bottom
                    GROUP BY [ScanDate]
                    ORDER BY [ScanDate] DESC;
                ";
                using (SqlCommand cmd = new SqlCommand(sqlDates, conn))
                using (SqlDataReader dr = cmd.ExecuteReader())
                {
                    while (dr.Read())
                    {
                        var d = new Dictionary<string, object>();
                        d["ScanDate"] = dr.GetValue(0);
                        d["筆數"] = dr.GetValue(1);
                        list.Add(d);
                    }
                }
                Response.Write(new JavaScriptSerializer().Serialize(list));
                return;
            }

            // ---- 模式 B：回傳指定條件的型態明細 ----
            string sql = @"
                SELECT
                    [ScanDate],
                    RTRIM([PatternType])    AS [型態分類],
                    RTRIM([代號])           AS [代號],
                    RTRIM([名稱])           AS [名稱],
                    CAST([現價] AS FLOAT)        AS [現價],
                    CAST([今日漲幅%] AS FLOAT)   AS [今日漲幅%],
                    [成交量],
                    RTRIM([產業分類])       AS [產業分類],
                    CAST([頸線價位] AS FLOAT)    AS [頸線價位],
                    CAST([左腳價] AS FLOAT)      AS [左腳價],
                    CAST([右腳價] AS FLOAT)      AS [右腳價],
                    [左腳天數],
                    [右腳天數],
                    CAST([突破幅度%] AS FLOAT)   AS [突破幅度%],
                    CAST([量測目標%] AS FLOAT)   AS [量測目標%],
                    RTRIM([型態狀態])       AS [型態狀態],
                    RTRIM(ISNULL([底部級別], N'')) AS [底部級別],
                    [視窗日數],
                    [幾何分],
                    [AI評分],
                    RTRIM(ISNULL([AI評語], N''))  AS [AI評語],
                    RTRIM(ISNULL([AI引擎], N''))  AS [AI引擎],
                    RTRIM([圖檔相對路徑])   AS [圖檔路徑],
                    RTRIM(ISNULL([特徵說明], N'')) AS [特徵說明]
                FROM dbo.Pattern_W_Bottom
                WHERE [ScanDate] = (CASE WHEN @d = 0
                        THEN (SELECT ISNULL(MAX([ScanDate]), 0) FROM dbo.Pattern_W_Bottom)
                        ELSE @d END)
                  AND (@s = N'' OR RTRIM([型態狀態]) = @s)
                  AND (@lv = N'' OR RTRIM(ISNULL([底部級別], N'')) = @lv)
                  AND ([AI評分] IS NULL OR [AI評分] >= @m)
                ORDER BY
                    CASE RTRIM(ISNULL([底部級別], N''))
                        WHEN N'大底' THEN 0 WHEN N'中底' THEN 1 WHEN N'小底' THEN 2 ELSE 3 END,
                    [AI評分] DESC, [幾何分] DESC, [突破幅度%] DESC;
            ";

            using (SqlCommand cmd = new SqlCommand(sql, conn))
            {
                cmd.Parameters.AddWithValue("@d", reqDate);
                cmd.Parameters.AddWithValue("@s", reqStatus);
                cmd.Parameters.AddWithValue("@lv", reqLevel);
                cmd.Parameters.AddWithValue("@m", minScore);

                using (SqlDataReader dr = cmd.ExecuteReader())
                {
                    while (dr.Read())
                    {
                        var d = new Dictionary<string, object>();
                        for (int i = 0; i < dr.FieldCount; i++)
                        {
                            d[dr.GetName(i)] = dr.IsDBNull(i) ? null : dr.GetValue(i);
                        }
                        list.Add(d);
                    }
                }
            }
        }
    }
    catch (Exception ex)
    {
        Response.Write("[{\"error\": " + new JavaScriptSerializer().Serialize(ex.Message) + "}]");
        return;
    }

    Response.Write(new JavaScriptSerializer().Serialize(list));
}
</script>
