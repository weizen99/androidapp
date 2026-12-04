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

    // 可選參數：?date=20261203 指定掃描日，?pattern=W底突破 篩型態
    int reqDate = 0;
    int.TryParse(Request.QueryString["date"], out reqDate);
    string reqPattern = (Request.QueryString["pattern"] ?? "").Trim();

    var list = new List<Dictionary<string, object>>();

    try
    {
        using (SqlConnection conn = new SqlConnection(connStr))
        {
            conn.Open();

            string sql = @"
                SELECT
                    [ScanDate],
                    RTRIM([PatternType])  AS [型態分類],
                    RTRIM([代號])         AS [代號],
                    RTRIM([名稱])         AS [名稱],
                    CAST([現價] AS FLOAT)         AS [現價],
                    CAST([今日漲幅%] AS FLOAT)    AS [今日漲幅%],
                    [成交量],
                    RTRIM([產業分類])     AS [產業分類],
                    CAST([頸線價位] AS FLOAT)     AS [頸線價位],
                    CAST([左側特徵價] AS FLOAT)   AS [左側特徵價],
                    CAST([右側特徵價] AS FLOAT)   AS [右側特徵價],
                    CAST([突破幅度%] AS FLOAT)    AS [突破幅度%],
                    RTRIM([型態狀態])     AS [型態狀態],
                    [AI型態評分],
                    RTRIM([圖檔相對路徑]) AS [圖檔路徑],
                    RTRIM([特徵說明])     AS [特徵說明]
                FROM dbo.Pattern_Chart_Recognition
                WHERE [ScanDate] = (SELECT ISNULL(MAX([ScanDate]), 0) FROM dbo.Pattern_Chart_Recognition)
                  AND (@d = 0 OR [ScanDate] = @d)
                  AND (@p = '' OR RTRIM([PatternType]) = @p)
                ORDER BY [AI型態評分] DESC, [突破幅度%] DESC, [代號] ASC;
            ";

            using (SqlCommand cmd = new SqlCommand(sql, conn))
            {
                cmd.Parameters.AddWithValue("@d", reqDate);
                cmd.Parameters.AddWithValue("@p", reqPattern);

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

    JavaScriptSerializer js = new JavaScriptSerializer();
    Response.Write(js.Serialize(list));
}
</script>
